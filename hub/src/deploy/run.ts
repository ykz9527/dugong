import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DeployScope, DeployStep } from '@hapi/protocol'
import { DeployRunStore, type StoredDeployRun } from '../store/deployRunStore'
import { loadDeployConfig, type DeployConfig, type DeployRunnerTarget } from './config'
import { countErrorLines, deployScope, errorSpike, isTestFile, neverAutoHits, scanAddedLines, sizeProblem } from './policy'
import {
    PRE_SWAP_DRY_RUN_MAX_AGE_MS,
    PreSwapProbeError,
    evaluatePreSwapProbeNeed,
    readCommitSchemaVersion,
    readUserVersionFromFile,
    runPreSwapStartupProbe
} from './preSwapProbe'
import {
    planRollbackStrategy,
    restoreDatabaseAtomicallyForRollback,
    verifyBinaryBackupReadable,
    verifySqliteBackup
} from './schemaRollback'

/**
 * The deploy process (design §4.2–4.4). The hub starts it in its own systemd
 * unit, so restarting the hub does not kill it. Two phases, one process each:
 *
 * - `check`: every gate, ending in a built binary and `ready`;
 * - `deploy`: after an admin's tap — back up, swap in the runbook's order,
 *   watch, and put the old programs back if anything breaks.
 *
 * Every step lands in `deploy_runs` as it happens.
 */

const MINUTE = 60_000
const GB = 1024 ** 3

class StepFailure extends Error {}

/** Pre-swap failure that cannot succeed on retry (e.g. schema incompatibility). */
class NonRetriableDeployFailure extends StepFailure {}

/** Broke after the swap; the old programs were put back. */
class RolledBack extends Error {}

/** Nothing was touched yet (artifact, disk, backup): the build stays, the run goes back to ready. */
let swapStarted = false

type Exec = { code: number; stdout: string; stderr: string }

type ExecOptions = { cwd?: string; env?: Record<string, string>; timeoutMs?: number }

async function exec(cmd: string[], options: ExecOptions = {}): Promise<Exec> {
    const proc = Bun.spawn({
        cmd,
        cwd: options.cwd,
        env: options.env ?? (process.env as Record<string, string>),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
    })
    const timer = setTimeout(() => proc.kill('SIGKILL'), options.timeoutMs ?? 2 * MINUTE)
    try {
        const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited
        ])
        return { code: proc.signalCode ? -1 : code, stdout, stderr }
    } finally {
        clearTimeout(timer)
    }
}

function tail(text: string, lines: number = 12): string {
    return text.trim().split('\n').slice(-lines).join('\n').slice(-2000)
}

async function must(cmd: string[], options: ExecOptions = {}, what: string = cmd.slice(0, 3).join(' ')): Promise<string> {
    const result = await exec(cmd, options)
    if (result.code !== 0) {
        throw new StepFailure(`${what} 失败（${result.code === -1 ? '超时' : `退出码 ${result.code}`}）\n${tail(result.stderr || result.stdout)}`)
    }
    return result.stdout
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function sha256(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject)
    })
}

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await fsp.access(targetPath)
        return true
    } catch {
        return false
    }
}

async function freeGb(path: string): Promise<number> {
    const stats = await fsp.statfs(path)
    return (stats.bavail * stats.bsize) / GB
}

/** A path for a remote shell: `~/` becomes that machine's `$HOME`. */
function remotePath(path: string): string {
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    return path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path)
}

function localPath(path: string): string {
    return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

/** Same-directory temp name, then rename: the swap is atomic. */
async function replaceFile(from: string, to: string, viaLink: boolean): Promise<void> {
    const temp = `${to}.new`
    await fsp.rm(temp, { force: true })
    if (viaLink) await fsp.link(from, temp)
    else await fsp.copyFile(from, temp)
    await fsp.rename(temp, to)
}

/** Clean env for build and test commands: no tokens leak into code under test. */
function buildEnv(extra: Record<string, string> = {}): Record<string, string> {
    const home = process.env.HOME ?? homedir()
    const path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    return {
        HOME: home,
        PATH: path.includes('.bun/bin') ? path : `${home}/.bun/bin:${path}`,
        LANG: process.env.LANG ?? 'C.UTF-8',
        ...extra
    }
}

class Recorder {
    readonly steps: DeployStep[]
    private store: DeployRunStore

    constructor(store: DeployRunStore, private readonly runId: string, existing: DeployStep[]) {
        this.store = store
        this.steps = [...existing]
    }

    rebindStore(store: DeployRunStore): void {
        this.store = store
        this.save()
    }

    private save(): void {
        this.store.setSteps(this.runId, this.steps)
    }

    async step(key: string, label: string, fn: () => Promise<string | null | void>): Promise<void> {
        const step: DeployStep = { key, label, status: 'running', startedAt: Date.now(), endedAt: null, detail: null }
        this.steps.push(step)
        this.save()
        console.log(`[deploy] ${label}…`)
        try {
            const detail = await fn()
            step.status = 'ok'
            step.detail = detail ?? null
        } catch (error) {
            step.status = 'failed'
            step.detail = error instanceof Error ? error.message : String(error)
            console.error(`[deploy] ${label} failed: ${step.detail}`)
            throw error instanceof StepFailure ? error : new StepFailure(step.detail)
        } finally {
            step.endedAt = Date.now()
            this.save()
        }
    }

    skip(key: string, label: string, detail: string): void {
        const now = Date.now()
        this.steps.push({ key, label, status: 'skipped', startedAt: now, endedAt: now, detail })
        this.save()
    }

    note(detail: string): void {
        const last = this.steps[this.steps.length - 1]
        if (last) {
            last.detail = last.detail ? `${last.detail}\n${detail}` : detail
            this.save()
        }
    }
}

type Context = {
    run: StoredDeployRun
    store: DeployRunStore
    config: DeployConfig
    db: Database
    dbOpen: boolean
    dbPath: string
    record: Recorder
    token: string
    closeDb: () => void
    reopenDb: () => void
}

type Health = { ok: boolean; commit: string | null }

async function readHealth(url: string): Promise<Health> {
    try {
        const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) })
        if (!response.ok) return { ok: false, commit: null }
        const body = await response.json() as { status?: string; commit?: string | null }
        return { ok: body.status === 'ok', commit: body.commit ?? null }
    } catch {
        return { ok: false, commit: null }
    }
}

type HubStatus = { machines: Array<{ id: string; active: boolean }> }

async function readHubStatus(url: string, token: string): Promise<HubStatus | null> {
    try {
        const response = await fetch(`${url}/cli/deploy/status`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000)
        })
        return response.ok ? await response.json() as HubStatus : null
    } catch {
        return null
    }
}

function buildDirFor(config: DeployConfig, runId: string): string {
    return join(config.buildRoot, `dg-build-${runId.slice(0, 8)}`)
}

// ---------------------------------------------------------------- check

async function checkPhase(ctx: Context, options: { force: boolean } = { force: false }): Promise<string[]> {
    const { config, run, record, store } = ctx
    const git = (args: string[], cwd: string = config.repo, timeoutMs?: number) => must(['git', ...args], { cwd, timeoutMs }, `git ${args[0]}`)
    const gitReadOnly = (args: string[], cwd: string = config.repo, timeoutMs?: number) => must(['git', '--no-optional-locks', ...args], { cwd, timeoutMs }, `git ${args[0]}`)
    const buildDir = buildDirFor(config, run.id)
    const warnings: string[] = []
    let commit = ''
    let base = ''
    let scope: DeployScope = 'web'

    await record.step('fetch', '取 main 并确认 PR 都已合并', async () => {
        await git(['fetch', '--no-tags', 'origin', `+refs/heads/${config.branch}:refs/remotes/origin/${config.branch}`], config.repo, 5 * MINUTE)
        commit = (await gitReadOnly(['rev-parse', `refs/remotes/origin/${config.branch}`])).trim()
        for (const pull of run.pulls) {
            const onMain = await exec(['git', '--no-optional-locks', 'merge-base', '--is-ancestor', pull.mergeCommit, commit], { cwd: config.repo })
            if (onMain.code !== 0) throw new StepFailure(`PR #${pull.number} 的合并提交 ${pull.mergeCommit.slice(0, 8)} 不在 ${config.branch} 上`)
        }
        store.update(run.id, { commit })
        return `${config.branch} = ${commit.slice(0, 8)}`
    })

    await record.step('live', '确认线上版本', async () => {
        const health = await readHealth(config.hub.url)
        const live = health.commit && /^[0-9a-f]{40}$/.test(health.commit) ? health.commit : store.lastDeployedCommit()
        if (!live) throw new StepFailure('线上 hub 没有报告提交号，也没有上一次部署的记录；这一次手动部署')
        const known = await exec(['git', '--no-optional-locks', 'cat-file', '-e', `${live}^{commit}`], { cwd: config.repo })
        if (known.code !== 0) throw new StepFailure(`本地仓库里没有线上的提交 ${live.slice(0, 8)}`)
        if (live === commit) throw new StepFailure('线上已经是这个提交')
        base = live
        store.update(run.id, { baseCommit: base })
        return `线上 ${base.slice(0, 8)}`
    })

    await record.step('diff', '检查改动范围', async () => {
        const names = (await gitReadOnly(['diff', '--name-only', base, commit])).split('\n').filter(Boolean)
        const hits = neverAutoHits(names)
        if (hits.length > 0) {
            const sample = hits.slice(0, 4).map((hit) => `${hit.path}（${hit.reason}）`).join('、')
            warnings.push(`改到敏感路径：${sample}${hits.length > 4 ? ` 等 ${hits.length} 个文件` : ''}`)
        }
        const size = sizeProblem(await gitReadOnly(['diff', '--numstat', base, commit]))
        if (size) {
            warnings.push(size)
        }
        const reporters = ctx.db.prepare(`SELECT DISTINCT reporter_name FROM bug_reports WHERE id IN (${run.reportIds.map(() => '?').join(',') || "''"})`)
            .all(...run.reportIds) as Array<{ reporter_name: string | null }>
        const findings = scanAddedLines(await gitReadOnly(['diff', '--unified=0', base, commit]), [
            homedir(),
            ...reporters.map((row) => row.reporter_name ?? '')
        ])
        if (findings.length > 0) throw new StepFailure(`改动里有不该出现的内容：\n${findings.join('\n')}`)
        scope = deployScope(names)
        store.update(run.id, { scope })
        const summary = `${names.length} 个文件，范围：${scope === 'web' ? '只有网页' : scope === 'hub' ? 'hub' : 'CLI，hub 和 runner 都要换'}`
        return warnings.length > 0 ? `${summary}\n告警：${warnings.join('；')}` : summary
    })

    await record.step('schema', '检查数据库结构', async () => {
        const live = (ctx.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
        const source = (await gitReadOnly(['show', `${commit}:hub/src/store/index.ts`]))
        const match = /export const SCHEMA_VERSION: number = (\d+)/.exec(source)
        if (!match) throw new StepFailure('没找到 SCHEMA_VERSION')
        if (Number(match[1]) !== live) {
            const warning = `数据库结构变更（v${live} → v${match[1]}）`
            warnings.push(warning)
            return `告警：${warning}`
        }
        return `schema ${live}`
    })

    await record.step('disk', '磁盘空间', async () => checkDisk(config, scope))

    await record.step('worktree', '准备构建目录', async () => {
        if (await pathExists(buildDir)) {
            await exec(['git', 'worktree', 'remove', '--force', buildDir], { cwd: config.repo })
            await fsp.rm(buildDir, { recursive: true, force: true })
        }
        await exec(['git', 'worktree', 'prune'], { cwd: config.repo })
        await git(['worktree', 'add', '--detach', buildDir, commit], config.repo, 5 * MINUTE)
        return buildDir
    })

    const testTmp = join(config.testTmpRoot, `dg-tmp-${run.id.slice(0, 8)}`)
    await fsp.mkdir(testTmp, { recursive: true })
    const env = buildEnv({ TMPDIR: testTmp })
    const inBuild = (cmd: string[], timeoutMs: number, what: string, cwd: string = buildDir) => must(cmd, { cwd, env, timeoutMs }, what)

    try {
        await record.step('install', '安装依赖', async () => {
            await inBuild(['bun', 'install', '--frozen-lockfile'], 15 * MINUTE, 'bun install')
        })
        await record.step('typecheck', '类型检查', async () => {
            await inBuild(['bun', 'run', 'typecheck'], 15 * MINUTE, 'bun typecheck')
        })
        await record.step('test', '全部测试', async () => {
            await inBuild(['bun', 'run', 'test'], 40 * MINUTE, 'bun run test')
        })
        await record.step('fixtures', 'fixtures 和代码一致', async () => {
            await inBuild(['bun', 'run', 'gen:fixtures'], 10 * MINUTE, 'gen:fixtures')
            const diff = await exec(['git', '--no-optional-locks', 'status', '--porcelain', '--', 'shared/fixtures'], { cwd: buildDir })
            if (diff.stdout.trim()) throw new StepFailure(`重新生成后 fixtures 变了：\n${tail(diff.stdout)}`)
        })
        const isFeatureOnly = run.reportIds.length > 0 && (() => {
            const rows = ctx.db.prepare(`SELECT triage FROM bug_reports WHERE id IN (${run.reportIds.map(() => '?').join(',')})`)
                .all(...run.reportIds) as Array<{ triage: string | null }>
            return rows.length > 0 && rows.every((row) => {
                if (!row.triage) return false
                try {
                    return (JSON.parse(row.triage) as { classification?: string }).classification === 'feature_request'
                } catch {
                    return false
                }
            })
        })()
        if (options.force) {
            record.skip('reproduce', '复现测试', '管理员强制部署，跳过复现门禁')
        } else if (run.reportIds.length === 0 || isFeatureOnly) {
            record.skip('reproduce', '复现测试', '非 bug 修复卡，跳过复现门禁')
        } else {
            await record.step('reproduce', '复现测试：没修时失败，修了以后通过', async () => {
                const lines: string[] = []
                for (const pull of run.pulls) lines.push(await reproduceGate(pull.number, pull.mergeCommit, buildDir, env))
                return lines.join('\n')
            })
        }
    } finally {
        await fsp.rm(testTmp, { recursive: true, force: true })
    }

    let artifact = ''
    let artifactSha = ''
    await record.step('build', '构建程序', async () => {
        await must(['bun', 'run', 'build:single-exe'], { cwd: buildDir, env: buildEnv({ DUGONG_BUILD_COMMIT: commit }), timeoutMs: 20 * MINUTE }, 'build:single-exe')
        artifact = join(buildDir, 'cli', 'dist-exe', 'bun-linux-x64-baseline', 'dugong')
        if (!(await pathExists(artifact))) throw new StepFailure(`构建完没有 ${artifact}`)
        artifactSha = await sha256(artifact)
        store.update(run.id, { artifact: { path: artifact, sha256: artifactSha, buildDir } })
        return `sha256 ${artifactSha.slice(0, 12)}`
    })

    await record.step('dry-run', '在数据库副本上试运行', async () => dryRun(ctx, artifact, commit))
    return warnings
}

async function checkDisk(config: DeployConfig, scope: DeployScope): Promise<string> {
    const lines: string[] = []
    const local = await freeGb(dirname(config.hub.binary))
    if (local < config.hub.minFreeGb) {
        throw new StepFailure(`本机剩 ${local.toFixed(1)} GB，少于 ${config.hub.minFreeGb} GB：先清理备份（需要负责人同意）`)
    }
    lines.push(`本机 ${local.toFixed(1)} GB`)
    if (scope === 'cli') {
        for (const runner of config.extraRunners.filter((target) => target.host)) {
            const out = await must(['ssh', ...SSH_OPTIONS, runner.host as string, `df -Pk ${remotePath(dirname(runner.binary))} | tail -1`], { timeoutMs: 2 * MINUTE }, `ssh ${runner.host}`)
            const free = Number(out.trim().split(/\s+/)[3]) * 1024 / GB
            if (!(free >= runner.minFreeGb)) {
                throw new StepFailure(`${runner.name} 剩 ${free.toFixed(1)} GB，少于 ${runner.minFreeGb} GB：先清理备份（需要负责人同意）`)
            }
            lines.push(`${runner.name} ${free.toFixed(1)} GB`)
        }
    }
    return lines.join('，')
}

/**
 * Design §4.2 item 3: the PR's new tests must fail without its fix and pass
 * with it, or they do not test this bug. Reads the merge commit against its
 * first parent, which covers squash merges (the pipeline's way).
 */
async function reproduceGate(number: number, merge: string, buildDir: string, env: Record<string, string>): Promise<string> {
    const changed = (await must(['git', '--no-optional-locks', 'diff', '--name-status', `${merge}^1`, merge], { cwd: buildDir }, 'git diff')).split('\n').filter(Boolean)
        .map((line) => {
            const [status, ...rest] = line.split('\t')
            return { status: status[0], path: rest[rest.length - 1] }
        })
    const tests = changed.filter((entry) => entry.status !== 'D' && isTestFile(entry.path)).map((entry) => entry.path)
    const fix = changed.filter((entry) => !isTestFile(entry.path))
    if (tests.length === 0) throw new StepFailure(`PR #${number} 没有加测试`)
    if (fix.length === 0) throw new StepFailure(`PR #${number} 只改了测试`)

    const runTests = async () => {
        const byPackage = new Map<string, string[]>()
        for (const path of tests) {
            const [pkg, ...rest] = path.split('/')
            byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), rest.join('/')])
        }
        for (const [pkg, files] of byPackage) {
            // Each package's own runner: bun test in hub/shared, vitest in cli/web.
            const result = await exec(['bun', 'run', 'test', ...files], { cwd: join(buildDir, pkg), env, timeoutMs: 15 * MINUTE })
            if (result.code !== 0) return false
        }
        return true
    }

    // Take the fix out: files it changed go back to the parent, files it added go away.
    for (const entry of fix) {
        if (entry.status === 'A') await fsp.rm(join(buildDir, entry.path), { force: true })
        else await must(['git', 'checkout', `${merge}^1`, '--', entry.path], { cwd: buildDir })
    }
    let failedWithout: boolean
    try {
        failedWithout = !(await runTests())
    } finally {
        await must(['git', 'checkout', 'HEAD', '--', ...fix.filter((entry) => entry.status !== 'D').map((entry) => entry.path)], { cwd: buildDir })
        for (const entry of fix.filter((item) => item.status === 'D')) await fsp.rm(join(buildDir, entry.path), { force: true })
    }
    if (!failedWithout) throw new StepFailure(`PR #${number} 的测试在没修的代码上也通过：没测到这个 bug`)
    if (!(await runTests())) throw new StepFailure(`PR #${number} 的测试在修好的代码上没通过`)
    return `PR #${number}：${tests.length} 个测试文件，没修时失败，修了以后通过`
}

/**
 * Transient outbound / wake queues cleared on the dry-run DB copy so the
 * isolated test hub cannot push to users, fire schedules, wake offline goal
 * leads, or poke Weixin sessions. Main tables (sessions, messages, tasks,
 * goals, users, bug reports) stay intact so migrations and queries exercise
 * real production rows.
 */
export const DRY_RUN_CLEARED_TABLES: readonly string[] = [
    'push_subscriptions',
    'fcm_devices',
    'task_schedule_slots',
    'task_schedules',
    'task_goal_events',
    'weixin_pending_alerts',
    'weixin_active_turns',
    'deploy_pending_pulls',
    'assistant_proposals',
    'assistant_proactive_state'
]

export function sanitizeDryRunDatabase(db: Database): string[] {
    const existing = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
            .map((row) => row.name)
    )
    const cleared: string[] = []
    for (const table of DRY_RUN_CLEARED_TABLES) {
        if (!existing.has(table)) continue
        db.exec(`DELETE FROM ${table};`)
        cleared.push(table)
    }
    return cleared
}

const DRY_RUN_ERROR_LINE = /\berror\b|^\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|SQLiteError|SqliteError|AggregateError)\s*:|\bUnhandled promise rejection\b/i
const EXPECTED_OFFLINE_RPC_HEADER = /^\s*RpcTargetMissingError:\s*RPC (?:handler not registered|socket disconnected):\s*\S+/
const EXPECTED_OFFLINE_RPC_INLINE = /\bRpcTargetMissingError\b.*RPC (?:handler not registered|socket disconnected):/
const BUN_SOURCE_SNIPPET_LINE = /(?:^|\s)\d+\s*\|\s/
const CARET_LINE = /^\s*\^\s*$/
const STACK_FRAME_LINE = /^\s+at\s+/
const FATAL_ERROR_HINT = /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|SQLiteError|SqliteError|EADDRINUSE|EACCES|ENOENT|Unhandled|migration|schema)\b/i

function isExpectedOfflineRpcLine(lines: readonly string[], index: number): boolean {
    const line = lines[index] ?? ''
    if (EXPECTED_OFFLINE_RPC_HEADER.test(line)) {
        return true
    }
    // Check Bun source snippets FIRST so a real error thrown on the same
    // minified bundle line as `class ... RpcTargetMissingError` is still caught.
    if (BUN_SOURCE_SNIPPET_LINE.test(line)) {
        for (let next = index + 1; next < Math.min(lines.length, index + 8); next += 1) {
            const candidate = lines[next] ?? ''
            if (EXPECTED_OFFLINE_RPC_HEADER.test(candidate)) {
                return true
            }
            if (BUN_SOURCE_SNIPPET_LINE.test(candidate) || CARET_LINE.test(candidate) || candidate.trim() === '') {
                continue
            }
            return false
        }
        return false
    }
    if (EXPECTED_OFFLINE_RPC_INLINE.test(line) && !FATAL_ERROR_HINT.test(line)) {
        return true
    }
    if (STACK_FRAME_LINE.test(line)) {
        for (let prev = index - 1; prev >= Math.max(0, index - 25); prev -= 1) {
            const candidate = lines[prev] ?? ''
            if (EXPECTED_OFFLINE_RPC_HEADER.test(candidate)) {
                return true
            }
            if (
                STACK_FRAME_LINE.test(candidate)
                || /^\s*(?:code|method):\s*"/.test(candidate)
                || candidate.trim() === ''
            ) {
                continue
            }
            return false
        }
    }
    return false
}

/**
 * Extract genuine runtime error lines from a no-runner dry-run hub log.
 * Filters out expected offline-runner `RpcTargetMissingError` blocks while
 * strictly preserving real errors, uncaught exceptions, migration/SQLite
 * failures, and unhandled rejections.
 */
export function extractDryRunErrorLines(log: string): string[] {
    const lines = log.split('\n')
    const errors: string[] = []
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (!DRY_RUN_ERROR_LINE.test(line)) continue
        if (isExpectedOfflineRpcLine(lines, i)) continue
        errors.push(line)
    }
    return errors
}

async function dryRun(ctx: Context, binary: string, commit: string): Promise<string> {
    const { config, run } = ctx
    const port = config.dryRun.port
    const home = join(config.buildRoot, `dg-dry-${run.id.slice(0, 8)}`)
    await fsp.rm(home, { recursive: true, force: true })
    await fsp.mkdir(home, { recursive: true })
    const dbCopy = join(home, 'dugong.db')
    ctx.db.exec(`VACUUM INTO '${dbCopy.replace(/'/g, "''")}'`)
    // So the test hub cannot push to anyone, fire schedules, wake offline goal leads, or fix bugs itself.
    const copy = new Database(dbCopy)
    sanitizeDryRunDatabase(copy)
    copy.close()

    const busy = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)
    if (busy) throw new StepFailure(`端口 ${port} 已被占用`)

    const logPath = join(home, 'hub.log')
    const proc = Bun.spawn({
        cmd: [binary, 'hub'],
        cwd: home,
        env: {
            HOME: process.env.HOME ?? homedir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            DUGONG_HOME: home,
            DUGONG_LISTEN_HOST: '127.0.0.1',
            DUGONG_LISTEN_PORT: String(port),
            CLI_API_TOKEN: ctx.token,
            DUGONG_BUGFIX_DISABLED: '1',
            DUGONG_DRY_RUN: '1'
        },
        stdin: 'ignore',
        stdout: Bun.file(logPath),
        stderr: Bun.file(`${logPath}.err`)
    })
    const url = `http://127.0.0.1:${port}`
    const lines: string[] = []
    try {
        let health: Health = { ok: false, commit: null }
        for (let i = 0; i < 90 && !health.ok; i++) {
            if (proc.exitCode !== null) {
                const errText = await readLog(`${logPath}.err`)
                throw new StepFailure(`试运行的 hub 退出了（${proc.exitCode}）\n${tail(errText || await readLog(logPath))}`)
            }
            await sleep(2000)
            health = await readHealth(url)
        }
        if (!health.ok) throw new StepFailure('试运行的 hub 3 分钟内没起来')
        if (health.commit !== commit) throw new StepFailure(`/health 报告 ${health.commit ?? '无'}，应为 ${commit.slice(0, 8)}`)
        lines.push('/health 正常')

        const auth = await fetch(`${url}/api/auth`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: ctx.token })
        })
        const authBody = await auth.json().catch(() => null) as { token?: string; code?: string } | null
        if (auth.status === 403 && authBody?.code === 'password_auth_required') {
            const statusRes = await fetch(`${url}/api/auth/status`)
            const statusBody = statusRes.ok ? await statusRes.json().catch(() => null) as { mode?: string } | null : null
            if (statusBody?.mode !== 'password') {
                throw new StepFailure(`/api/auth/status 返回 ${statusRes.status}`)
            }
            const cliSessions = await fetch(`${url}/cli/peers/sessions?limit=1`, {
                headers: { authorization: `Bearer ${ctx.token}` }
            })
            if (!cliSessions.ok) throw new StepFailure(`/cli/peers/sessions 返回 ${cliSessions.status}`)
            lines.push('/api/auth/status、/cli/peers/sessions 正常')
        } else {
            const jwt = auth.ok ? authBody?.token : undefined
            if (!jwt) throw new StepFailure(`/api/auth 返回 ${auth.status}`)
            for (const path of ['/api/sessions', '/api/tasks']) {
                const response = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${jwt}` } })
                if (!response.ok) throw new StepFailure(`${path} 返回 ${response.status}`)
            }
            lines.push('/api/sessions、/api/tasks 正常')
        }

        const index = await fetch(`${url}/`, { headers: { 'accept-encoding': 'gzip' } })
        const html = index.ok ? await index.text() : ''
        const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1]
        if (!script) throw new StepFailure(`网页首页没有主 JS（HTTP ${index.status}）`)
        const asset = await fetch(`${url}${script}`, { headers: { 'accept-encoding': 'gzip' } })
        if (!asset.ok || (await asset.arrayBuffer()).byteLength < 1000) throw new StepFailure(`${script} 返回 ${asset.status}`)
        lines.push('网页和主 JS 正常')

        // The web app as a LAN browser reaches it: Origin and Host agree.
        const lan = `${config.dryRun.lanHost}:${port}`
        const socket = await fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers: { host: lan, origin: `http://${lan}` } })
        if (!socket.ok) throw new StepFailure(`socket 握手（Origin http://${lan}）返回 ${socket.status}`)
        lines.push('socket 握手正常')

        const before = extractDryRunErrorLines(await readCombinedLog(logPath)).length
        await sleep(60_000)
        if (proc.exitCode !== null) throw new StepFailure(`试运行的 hub 中途退出了（${proc.exitCode}）`)
        const log = await readCombinedLog(logPath)
        const errors = extractDryRunErrorLines(log)
        if (errors.length > 0) {
            const sample = errors.slice(0, 3).join('\n')
            throw new StepFailure(`试运行日志里有 ${errors.length} 行错误（启动时 ${before} 行）：\n${sample}`)
        }
        lines.push('运行 60 秒没有错误')
        return lines.join('，')
    } finally {
        proc.kill('SIGTERM')
        const exited = await Promise.race([proc.exited.then(() => true), sleep(10_000).then(() => false)])
        if (!exited) proc.kill('SIGKILL')
        await fsp.rm(home, { recursive: true, force: true })
    }
}

async function readLog(path: string): Promise<string> {
    try {
        return await fsp.readFile(path, 'utf8')
    } catch {
        return ''
    }
}

async function readCombinedLog(logPath: string): Promise<string> {
    const [stdoutLog, stderrLog] = await Promise.all([readLog(logPath), readLog(`${logPath}.err`)])
    return `${stdoutLog}\n${stderrLog}`
}

// ---------------------------------------------------------------- deploy

const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15']

async function systemctl(args: string[]): Promise<string> {
    return must(['systemctl', '--user', ...args], { timeoutMs: 3 * MINUTE }, `systemctl ${args.join(' ')}`)
}

async function unitProperty(unit: string, property: string): Promise<string> {
    return (await systemctl(['show', '-p', property, '--value', unit])).trim()
}

type RunnerHealth = { ok: boolean; restarts: number; detail: string }

async function readRunner(config: DeployConfig): Promise<RunnerHealth> {
    const mainPid = Number(await unitProperty(config.runner.unit, 'MainPID'))
    const restarts = Number(await unitProperty(config.runner.unit, 'NRestarts'))
    let statePid = 0
    try {
        statePid = Number((JSON.parse(await fsp.readFile(config.runner.stateFile, 'utf8')) as { pid?: number }).pid ?? 0)
    } catch {
        // Missing for a few seconds while the runner starts.
    }
    const ok = mainPid > 0 && mainPid === statePid
    return { ok, restarts, detail: `MainPID ${mainPid}，state pid ${statePid || '无'}，NRestarts ${restarts}` }
}

async function stopRunnerForSwap(config: DeployConfig): Promise<void> {
    await systemctl(['stop', config.runner.unit])
    await must(['bash', '-c', 'set -a; . "$0"; set +a; exec "$@"', config.envFile, ...config.runner.stop], { timeoutMs: 2 * MINUTE }, 'runner stop')
}

/** The runbook's order: stop the runner, `runner stop`, swap, restart the hub, start the runner. */
async function swapHub(config: DeployConfig, install: () => Promise<void> | void): Promise<void> {
    await stopRunnerForSwap(config)
    await install()
    await systemctl(['restart', config.hub.unit])
    await systemctl(['start', config.runner.unit])
}

async function stopHubAndRunner(config: DeployConfig): Promise<void> {
    await stopRunnerForSwap(config)
    await systemctl(['stop', config.hub.unit])
}

async function startHubAndRunner(config: DeployConfig): Promise<void> {
    await systemctl(['start', config.hub.unit])
    await systemctl(['start', config.runner.unit])
}

async function waitForHub(config: DeployConfig, commit: string | null, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs
    let last: Health = { ok: false, commit: null }
    while (Date.now() < until) {
        last = await readHealth(config.hub.url)
        if (last.ok && (commit === null || last.commit === commit)) return
        await sleep(3000)
    }
    throw new StepFailure(last.ok ? `/health 报告 ${last.commit ?? '无'}，应为 ${commit?.slice(0, 8)}` : `${Math.round(timeoutMs / 1000)} 秒内 /health 没有恢复`)
}

async function waitForRunner(config: DeployConfig, timeoutMs: number): Promise<RunnerHealth> {
    const until = Date.now() + timeoutMs
    let last = await readRunner(config)
    while (!last.ok && Date.now() < until) {
        await sleep(5000)
        last = await readRunner(config)
    }
    if (!last.ok) throw new StepFailure(`runner 没有回到正常状态：${last.detail}`)
    return last
}

async function swapRunner(runner: DeployRunnerTarget, artifact: string, artifactSha: string, tag: string): Promise<void> {
    const backup = `${runner.binary}.bak-${tag}`
    if (!runner.host) {
        const binary = localPath(runner.binary)
        await fsp.rm(localPath(backup), { force: true })
        await fsp.link(binary, localPath(backup))
        await replaceFile(artifact, binary, false)
        if (await sha256(binary) !== artifactSha) throw new StepFailure(`${runner.name}：sha256 不对`)
        await systemctl(['restart', runner.unit])
        return
    }
    const host = runner.host
    const target = runner.binary.startsWith('~/') ? runner.binary.slice(2) : runner.binary
    // The 37.2 disk is slow: generous timeouts, one ssh per step.
    await must(['scp', ...SSH_OPTIONS, '-q', artifact, `${host}:${target}.new`], { timeoutMs: 15 * MINUTE }, `scp → ${runner.name}`)
    const remoteSha = (await must(['ssh', ...SSH_OPTIONS, host, `sha256sum ${remotePath(`${runner.binary}.new`)}`], { timeoutMs: 10 * MINUTE }, `sha256 ${runner.name}`)).trim().split(/\s+/)[0]
    if (remoteSha !== artifactSha) throw new StepFailure(`${runner.name}：sha256 不对（${remoteSha.slice(0, 12)}）`)
    await must(['ssh', ...SSH_OPTIONS, host, [
        `ln -f ${remotePath(runner.binary)} ${remotePath(backup)}`,
        `chmod 755 ${remotePath(`${runner.binary}.new`)}`,
        `mv ${remotePath(`${runner.binary}.new`)} ${remotePath(runner.binary)}`,
        `systemctl --user restart ${runner.unit}`
    ].join(' && ')], { timeoutMs: 10 * MINUTE }, `换 ${runner.name}`)
}

/** No backup means the swap never got that far: nothing to put back. */
async function restoreRunner(runner: DeployRunnerTarget, tag: string): Promise<void> {
    const backup = `${runner.binary}.bak-${tag}`
    if (!runner.host) {
        if (!(await pathExists(localPath(backup)))) return
        await replaceFile(localPath(backup), localPath(runner.binary), true)
        await systemctl(['restart', runner.unit])
        return
    }
    await must(['ssh', ...SSH_OPTIONS, runner.host, [
        `test -e ${remotePath(backup)} || exit 0`,
        `ln -f ${remotePath(backup)} ${remotePath(`${runner.binary}.new`)}`,
        `mv ${remotePath(`${runner.binary}.new`)} ${remotePath(runner.binary)}`,
        `systemctl --user restart ${runner.unit}`
    ].join(' && ')], { timeoutMs: 10 * MINUTE }, `恢复 ${runner.name}`)
}

function journalErrors(unit: string, sinceMs: number, untilMs?: number): Promise<number> {
    const args = ['journalctl', '--user', '-u', unit, '-o', 'cat', '--no-pager', `--since=@${Math.floor(sinceMs / 1000)}`]
    if (untilMs) args.push(`--until=@${Math.floor(untilMs / 1000)}`)
    return exec(args, { timeoutMs: MINUTE }).then((result) => countErrorLines(result.stdout))
}

/** Check whether the currently live hub already includes `targetCommit` (prevents accidental downgrade). */
export async function checkLiveBeforeSwap(
    repoDir: string,
    liveUrl: string,
    targetCommit: string,
    deps: {
        readHealthFn?: (url: string) => Promise<Health>
        isAncestorFn?: (repoDir: string, liveCommit: string, targetCommit: string) => Promise<boolean>
    } = {}
): Promise<{ liveCommit: string | null; alreadyLive: boolean }> {
    const health = await (deps.readHealthFn ?? readHealth)(liveUrl)
    const liveCommit = health.ok && health.commit && /^[0-9a-f]{40}$/.test(health.commit) ? health.commit : null
    if (!liveCommit) return { liveCommit: null, alreadyLive: false }
    const alreadyLive = await (deps.isAncestorFn ?? isCommitAncestorOfLive)(repoDir, liveCommit, targetCommit)
    return { liveCommit, alreadyLive }
}

async function runPreSwapProbeIfNeeded(ctx: Context, input: {
    commit: string
    artifactPath: string
    dbBackupPath: string
    liveCommitBeforeSwap: string | null
    schemaBefore: number
}): Promise<{ backupBinarySchema: number | null }> {
    const { config, run, record } = ctx
    const [targetSchemaVersion, backupBinarySchema] = await Promise.all([
        readCommitSchemaVersion(config.repo, input.commit),
        input.liveCommitBeforeSwap ? readCommitSchemaVersion(config.repo, input.liveCommitBeforeSwap) : Promise.resolve(null)
    ])
    const probeNeed = evaluatePreSwapProbeNeed({
        steps: record.steps,
        baseCommit: run.baseCommit,
        liveCommit: input.liveCommitBeforeSwap,
        liveDbVersion: input.schemaBefore,
        targetSchemaVersion
    })
    if (!probeNeed.run) {
        record.skip(
            'pre-swap-probe',
            '切换前实景启动预检',
            `距 dry-run 不足 ${Math.round(PRE_SWAP_DRY_RUN_MAX_AGE_MS / MINUTE)} 分钟且线上版本与数据库结构未变化，跳过重复探针`
        )
        return { backupBinarySchema }
    }

    await record.step('pre-swap-probe', '切换前实景启动预检', async () => {
        if (targetSchemaVersion !== null && targetSchemaVersion < input.schemaBefore) {
            throw new NonRetriableDeployFailure(
                `目标提交数据库结构版本 v${targetSchemaVersion} 低于当前线上数据库 v${input.schemaBefore}，已阻止停服替换（需基于最新 main 重新构建）`
            )
        }
        try {
            const result = await runPreSwapStartupProbe({
                artifactPath: input.artifactPath,
                dbBackupPath: input.dbBackupPath,
                expectedCommit: input.commit,
                token: ctx.token,
                buildRoot: config.buildRoot,
                sanitizeDb: sanitizeDryRunDatabase
            })
            const schemaNote = result.schemaAfterProbe !== result.schemaBeforeProbe
                ? `schema v${result.schemaBeforeProbe} → v${result.schemaAfterProbe}`
                : `schema v${result.schemaAfterProbe}`
            return `触发原因：${probeNeed.reasons.join('；')}\n隔离端口 ${result.port} /health 通过，${schemaNote}`
        } catch (error) {
            if (error instanceof PreSwapProbeError && error.nonRetriable) {
                throw new NonRetriableDeployFailure(error.message)
            }
            throw error
        }
    })
    return { backupBinarySchema }
}

type DeployRollbackDeps = {
    swapHubFn?: (config: DeployConfig, install: () => Promise<void> | void) => Promise<void>
    stopHubAndRunnerFn?: (config: DeployConfig) => Promise<void>
    startHubAndRunnerFn?: (config: DeployConfig) => Promise<void>
    restoreRunnerFn?: (runner: DeployRunnerTarget, tag: string) => Promise<void>
    waitForHubFn?: (config: DeployConfig, commit: string | null, timeoutMs: number) => Promise<void>
}

async function executeDeployRollback(
    ctx: Context,
    input: {
        hubBackup: string
        dbBackupPath: string | null
        schemaBefore: number
        backupBinarySchema: number | null
        swapped: readonly DeployRunnerTarget[]
        tag: string
    },
    deps: DeployRollbackDeps = {}
): Promise<string> {
    const { config } = ctx
    const swapHubFn = deps.swapHubFn ?? swapHub
    const stopHubAndRunnerFn = deps.stopHubAndRunnerFn ?? stopHubAndRunner
    const startHubAndRunnerFn = deps.startHubAndRunnerFn ?? startHubAndRunner
    const restoreRunnerFn = deps.restoreRunnerFn ?? restoreRunner
    const waitForHubFn = deps.waitForHubFn ?? waitForHub

    const schemaAfter = readUserVersionFromFile(ctx.dbPath)
    const strategy = planRollbackStrategy({
        schemaBefore: input.schemaBefore,
        schemaAfter,
        backupBinarySchema: input.backupBinarySchema,
        dbBackupPath: input.dbBackupPath
    })
    if (strategy.mode === 'unsafe') {
        throw new StepFailure(strategy.message)
    }
    if (strategy.mode === 'binary-only') {
        await swapHubFn(config, () => replaceFile(input.hubBackup, config.hub.binary, true))
        for (const runner of input.swapped) await restoreRunnerFn(runner, input.tag)
        await waitForHubFn(config, null, 3 * MINUTE)
        return '只回滚程序，数据库不动'
    }

    const [binaryVerified, dbVerified] = await Promise.all([
        verifyBinaryBackupReadable(input.hubBackup),
        verifySqliteBackup(strategy.dbBackupPath, strategy.toSchema)
    ])
    if (!binaryVerified.ok) {
        throw new StepFailure(binaryVerified.reason)
    }
    if (!dbVerified.ok) {
        throw new StepFailure(dbVerified.reason)
    }

    await stopHubAndRunnerFn(config)
    let restored: { failedCopyPath: string; restoredSchema: number }
    try {
        ctx.closeDb()
        restored = await restoreDatabaseAtomicallyForRollback({
            liveDbPath: ctx.dbPath,
            dbBackupPath: strategy.dbBackupPath,
            backupDir: config.hub.backupDir,
            tag: input.tag,
            expectedBackupSchema: strategy.toSchema,
            failedSchema: strategy.fromSchema
        })
        await replaceFile(input.hubBackup, config.hub.binary, true)
        await startHubAndRunnerFn(config)
    } finally {
        ctx.reopenDb()
    }

    for (const runner of input.swapped) await restoreRunnerFn(runner, input.tag)
    await waitForHubFn(config, null, 3 * MINUTE)
    return `已回滚程序并将数据库从 v${strategy.fromSchema} 恢复至停服前备份 v${restored.restoredSchema}（失败现场保留于 ${restored.failedCopyPath}）`
}

export async function executeDeployRollbackForTests(
    input: {
        config: DeployConfig
        dbPath: string
        runId: string
        hubBackup: string
        dbBackupPath: string | null
        schemaBefore: number
        backupBinarySchema: number | null
        swapped?: readonly DeployRunnerTarget[]
        tag: string
    },
    deps: DeployRollbackDeps = {}
): Promise<{ detail: string; steps: DeployStep[] }> {
    const ctx = createDeployContext(input.config, input.dbPath, input.runId, 'test-rollback-token')
    try {
        let detail = ''
        await ctx.record.step('rollback', '回滚程序', async () => {
            detail = await executeDeployRollback(ctx, {
                hubBackup: input.hubBackup,
                dbBackupPath: input.dbBackupPath,
                schemaBefore: input.schemaBefore,
                backupBinarySchema: input.backupBinarySchema,
                swapped: input.swapped ?? [],
                tag: input.tag
            }, deps)
            return detail
        })
        return { detail, steps: ctx.record.steps }
    } finally {
        ctx.closeDb()
    }
}

/**
 * Swaps without waiting for sessions to go idle: they run outside the hub and
 * runner processes, keep going through the restart and reconnect on their own.
 */
async function deployPhase(ctx: Context): Promise<void> {
    const { config, run, record } = ctx
    const artifact = run.artifact
    if (!artifact || !run.commit || !run.scope) throw new StepFailure('检查阶段没有留下程序')
    const commit = run.commit
    const tag = `deploy-${run.id.slice(0, 8)}`
    const hubBackup = `${config.hub.binary}.bak-${tag}`
    const runners = run.scope === 'cli' ? config.extraRunners : []

    let alreadyLive = false
    let liveCommitBeforeSwap: string | null = null
    await record.step('live-check', '核对线上版本', async () => {
        const check = await checkLiveBeforeSwap(config.repo, config.hub.url, commit)
        liveCommitBeforeSwap = check.liveCommit
        if (check.alreadyLive && check.liveCommit) {
            alreadyLive = true
            return `线上 ${check.liveCommit.slice(0, 8)} 已包含 ${commit.slice(0, 8)}，跳过替换`
        }
        return check.liveCommit ? `线上 ${check.liveCommit.slice(0, 8)} → ${commit.slice(0, 8)}` : `准备部署 ${commit.slice(0, 8)}`
    })
    if (alreadyLive) return

    await record.step('artifact', '核对程序', async () => {
        if (!(await pathExists(artifact.path)) || await sha256(artifact.path) !== artifact.sha256) throw new StepFailure('构建好的程序不见了或被改过')
        return `sha256 ${artifact.sha256.slice(0, 12)}`
    })

    await record.step('disk', '磁盘空间', async () => checkDisk(config, run.scope as DeployScope))

    let dbBackupPath = ''
    let schemaBefore = 0
    await record.step('backup', '备份程序和数据库', async () => {
        await fsp.rm(hubBackup, { force: true })
        await fsp.link(config.hub.binary, hubBackup)
        await fsp.mkdir(config.hub.backupDir, { recursive: true })
        const dbBackup = join(config.hub.backupDir, `dugong-${tag}.db`)
        await fsp.rm(dbBackup, { force: true })
        ctx.db.exec(`VACUUM INTO '${dbBackup.replace(/'/g, "''")}'`)
        dbBackupPath = dbBackup
        schemaBefore = readUserVersionFromFile(dbBackup)
        return `${hubBackup}\n${dbBackup}`
    })

    const { backupBinarySchema } = await runPreSwapProbeIfNeeded(ctx, {
        commit,
        artifactPath: artifact.path,
        dbBackupPath,
        liveCommitBeforeSwap,
        schemaBefore
    })

    const before = await readHubStatus(config.hub.url, ctx.token)
    const onlineBefore = new Set((before?.machines ?? []).filter((machine) => machine.active).map((machine) => machine.id))
    const watchMs = (run.scope === 'web' ? config.watchMinutes.web : config.watchMinutes.other) * MINUTE
    const swapAt = Date.now()
    const errorsBefore = await journalErrors(config.hub.unit, swapAt - watchMs, swapAt)
    const swapped: DeployRunnerTarget[] = []
    let restarts = 0

    swapStarted = true
    try {
        await record.step('swap-hub', '换 hub 和本机 runner', async () => {
            await swapHub(config, async () => {
                await replaceFile(artifact.path, config.hub.binary, false)
            })
            if (await sha256(config.hub.binary) !== artifact.sha256) throw new StepFailure('换上去的程序 sha256 不对')
            return null
        })
        await record.step('check-hub', '确认 hub 和 runner', async () => {
            await waitForHub(config, commit, 3 * MINUTE)
            const runner = await waitForRunner(config, 3 * MINUTE)
            restarts = runner.restarts
            return `/health ${commit.slice(0, 8)}；${runner.detail}`
        })
        for (const runner of runners) {
            swapped.push(runner)
            await record.step(`swap-${runner.unit}`, `换 ${runner.name}`, async () => {
                await swapRunner(runner, artifact.path, artifact.sha256, tag)
            })
        }
        if (run.scope !== 'cli' && config.extraRunners.length > 0) {
            record.skip('runners', '其他 runner', '没改 CLI，不用换')
        }
        ctx.store.transition(run.id, ['deploying'], 'watching')
        await record.step('watch', `观察 ${Math.round(watchMs / MINUTE)} 分钟`, async () => {
            await watch(ctx, { until: Date.now() + watchMs, commit, restarts, errorsBefore, swapAt, onlineBefore })
            return null
        })
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        let rollbackError: string | null = null
        await record.step('rollback', '回滚程序', async () => {
            return await executeDeployRollback(ctx, {
                hubBackup,
                dbBackupPath,
                schemaBefore,
                backupBinarySchema,
                swapped,
                tag
            })
        }).catch((rollback: unknown) => {
            rollbackError = rollback instanceof Error ? rollback.message : String(rollback)
        })
        throw new RolledBack(rollbackError ? `${reason}\n回滚也失败了，需要人工处理：${rollbackError}` : reason)
    }
}

async function watch(ctx: Context, input: {
    until: number
    commit: string
    restarts: number
    errorsBefore: number
    swapAt: number
    onlineBefore: Set<string>
}): Promise<void> {
    const { config } = ctx
    let healthFailures = 0
    const offlineSince = new Map<string, number>()
    while (Date.now() < input.until) {
        await sleep(30_000)
        const health = await readHealth(config.hub.url)
        healthFailures = health.ok && health.commit === input.commit ? 0 : healthFailures + 1
        if (healthFailures >= 3) throw new StepFailure(health.ok ? `/health 报告 ${health.commit ?? '无'}` : '/health 连续 3 次不通')

        const runner = await readRunner(config)
        if (runner.restarts !== input.restarts) throw new StepFailure(`runner 重启了（NRestarts ${input.restarts} → ${runner.restarts}）`)
        if (!runner.ok) throw new StepFailure(`runner 不正常：${runner.detail}`)

        const errors = await journalErrors(config.hub.unit, input.swapAt)
        if (errorSpike(input.errorsBefore, errors)) throw new StepFailure(`hub 日志错误 ${errors} 行，部署前同样时长 ${input.errorsBefore} 行`)

        const status = await readHubStatus(config.hub.url, ctx.token)
        const online = new Set((status?.machines ?? []).filter((machine) => machine.active).map((machine) => machine.id))
        for (const id of input.onlineBefore) {
            if (online.has(id)) {
                offlineSince.delete(id)
                continue
            }
            const since = offlineSince.get(id) ?? Date.now()
            offlineSince.set(id, since)
            if (Date.now() - since > 3 * MINUTE) throw new StepFailure(`机器 ${id.slice(0, 8)} 掉线超过 3 分钟`)
        }
    }
}

async function cleanup(config: DeployConfig, run: StoredDeployRun): Promise<void> {
    const buildDir = run.artifact?.buildDir ?? buildDirFor(config, run.id)
    if (!(await pathExists(buildDir))) return
    await exec(['git', 'worktree', 'remove', '--force', buildDir], { cwd: config.repo, timeoutMs: 5 * MINUTE })
    await fsp.rm(buildDir, { recursive: true, force: true })
    await exec(['git', 'worktree', 'prune'], { cwd: config.repo })
}

/** Remove the build left by a run that will not deploy (the hub calls this on 「不部署」). */
export async function cleanupBuild(config: DeployConfig, run: StoredDeployRun): Promise<void> {
    await cleanup(config, run)
}

/**
 * True when `targetCommit` is already an ancestor of (or equal to) `liveCommit`
 * in `repoDir`. Fetches `origin` once if either commit is not yet local.
 */
export async function isCommitAncestorOfLive(repoDir: string, liveCommit: string, targetCommit: string): Promise<boolean> {
    if (!liveCommit || !targetCommit) return false
    if (liveCommit === targetCommit) return true
    const hasBoth = async () => {
        const [a, b] = await Promise.all([
            exec(['git', '--no-optional-locks', 'cat-file', '-e', `${liveCommit}^{commit}`], { cwd: repoDir, timeoutMs: 15_000 }),
            exec(['git', '--no-optional-locks', 'cat-file', '-e', `${targetCommit}^{commit}`], { cwd: repoDir, timeoutMs: 15_000 })
        ])
        return a.code === 0 && b.code === 0
    }
    if (!(await hasBoth())) {
        await exec(['git', 'fetch', '--no-tags', 'origin'], { cwd: repoDir, timeoutMs: 60_000 })
        if (!(await hasBoth())) return false
    }
    const ancestor = await exec(['git', '--no-optional-locks', 'merge-base', '--is-ancestor', targetCommit, liveCommit], { cwd: repoDir, timeoutMs: 15_000 })
    return ancestor.code === 0
}

// ---------------------------------------------------------------- entry

function parseArgs(argv: string[]): { id: string; phase: 'check' | 'deploy'; db: string; config: string; autoDeploy: boolean; force: boolean } {
    const get = (name: string) => {
        const index = argv.indexOf(name)
        return index >= 0 ? argv[index + 1] : undefined
    }
    const id = get('--id')
    const phase = get('--phase')
    const db = get('--db')
    const config = get('--config')
    if (!id || !db || !config || (phase !== 'check' && phase !== 'deploy')) {
        throw new Error('usage: deploy-run --id <run> --phase check|deploy --db <hub db> --config <deploy.json> [--auto-deploy] [--force]')
    }
    return {
        id,
        phase,
        db,
        config,
        autoDeploy: argv.includes('--auto-deploy'),
        force: argv.includes('--force')
    }
}

function openDeployDatabase(dbPath: string): { db: Database; store: DeployRunStore } {
    const db = new Database(dbPath)
    db.exec('PRAGMA busy_timeout = 10000')
    return { db, store: new DeployRunStore(db) }
}

function createDeployContext(config: DeployConfig, dbPath: string, runId: string, token: string): Context {
    const opened = openDeployDatabase(dbPath)
    const run = opened.store.get(runId)
    if (!run) {
        opened.db.close()
        throw new Error(`No deploy run ${runId}`)
    }
    const record = new Recorder(opened.store, run.id, run.steps)
    const ctx: Context = {
        run,
        store: opened.store,
        config,
        db: opened.db,
        dbOpen: true,
        dbPath,
        record,
        token,
        closeDb() {
            if (!ctx.dbOpen) return
            ctx.db.close()
            ctx.dbOpen = false
        },
        reopenDb() {
            if (ctx.dbOpen) return
            const next = openDeployDatabase(ctx.dbPath)
            ctx.db = next.db
            ctx.store = next.store
            ctx.dbOpen = true
            ctx.record.rebindStore(next.store)
        }
    }
    return ctx
}

export async function runDeployProcess(argv: string[]): Promise<number> {
    swapStarted = false
    const args = parseArgs(argv)
    const config = await loadDeployConfig(args.config)
    const token = process.env.CLI_API_TOKEN?.trim()
    if (!token) throw new Error('CLI_API_TOKEN is not set')

    const ctx = createDeployContext(config, args.db, args.id, token)
    const expected = args.phase === 'check' ? 'checking' : 'deploying'
    if (ctx.run.status !== expected) {
        const actual = ctx.run.status
        ctx.closeDb()
        throw new Error(`Run ${args.id} is ${actual}, not ${expected}`)
    }

    try {
        if (args.phase === 'check') {
            const warnings = await checkPhase(ctx, { force: args.force })
            const warningText = warnings.length > 0 ? `告警：${warnings.join('；')}` : null
            ctx.store.transition(ctx.run.id, ['checking'], 'ready', warningText)
            // Proceed straight into deploy when clean or explicitly forced by an admin;
            // when soft warnings appeared on an unforced run, pause at `ready` so the
            // admin can review the warning and tap Force deploy without rebuilding.
            if (args.autoDeploy && (warnings.length === 0 || args.force) && ctx.store.transition(ctx.run.id, ['ready'], 'deploying')) {
                ctx.run = ctx.store.get(ctx.run.id) ?? ctx.run
                await deployPhase(ctx)
                ctx.store.transition(ctx.run.id, ['deploying', 'watching'], 'done')
                await cleanup(config, ctx.store.get(ctx.run.id) ?? ctx.run)
            }
        } else {
            await deployPhase(ctx)
            ctx.store.transition(ctx.run.id, ['deploying', 'watching'], 'done')
            await cleanup(config, ctx.store.get(ctx.run.id) ?? ctx.run)
        }
        return 0
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const latest = ctx.store.get(ctx.run.id)
        if (error instanceof RolledBack) {
            ctx.store.transition(ctx.run.id, ['deploying', 'watching'], 'rolled_back', reason)
        } else if (
            !(error instanceof NonRetriableDeployFailure)
            && (args.phase === 'deploy' || (args.autoDeploy && latest?.status === 'deploying'))
            && !swapStarted
        ) {
            // Nothing changed: keep the build so an admin can tap again.
            ctx.store.transition(ctx.run.id, ['deploying'], 'ready', reason)
            return 1
        } else {
            ctx.store.transition(ctx.run.id, ['checking', 'deploying', 'watching'], 'failed', reason)
        }
        await cleanup(config, ctx.store.get(ctx.run.id) ?? ctx.run).catch(() => {})
        return 1
    } finally {
        ctx.closeDb()
    }
}

