/**
 * Linux per-session systemd user scope isolation and OOM exit inspection.
 *
 * When the runner operates on Linux with a working `systemd --user` manager,
 * each spawned session runs in its own transient `.scope` unit
 * (`dugong-session-<id>-<nonce>.scope`). Because `systemd-run --user --scope`
 * moves itself into the new cgroup and `execvp()`s the session CLI directly:
 *   - Child PID, `/proc/<pid>/stat` start marker, cwd, env, stdio pipes,
 *     and exit code/signal semantics remain identical to direct spawning.
 *   - Each session (and its descendant agent / compiler / test processes) gets
 *     its own cgroup so `systemd-oomd` targets only the runaway session instead
 *     of killing the runner unit and every unrelated session alongside it.
 *   - Stopping a session can also stop its scope unit, reaping detached
 *     grandchildren that reparented to PID 1.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { SessionChildExitReason } from '@hapi/protocol'
import { logger } from '@/ui/logger'

export const SESSION_SCOPE_PREFIX = 'dugong-session-'
const SESSION_SCOPE_UNIT_PATTERN = /^dugong-session-[A-Za-z0-9._-]+\.scope$/
const SYSTEMD_MEMORY_LIMIT_PATTERN = /^(?:infinity|\d+(?:\.\d+)?(?:[KMGTPE]|B|%)?)$/i
const DEFAULT_SCOPE_TIMEOUT_STOP_SEC = '5s'
const PROBE_TIMEOUT_MS = 3_000
const STOP_SCOPE_TIMEOUT_MS = 8_000
const OOM_INSPECT_TIMEOUT_MS = 1_500
const JOURNAL_RETRY_DELAY_MS = 100

export interface SystemdScopeConfig {
    unitName: string
    memoryHigh?: string
    memoryMax?: string
    timeoutStopSec?: string
    description?: string
}

export interface SystemdScopeProbeResult {
    available: boolean
    reason?: string
}

export interface ChildExitOomDiagnosis {
    reason?: SessionChildExitReason
    detail?: string
}

export interface SystemdCommandRunnerResult {
    exitCode: number | null
    stdout: string
    stderr: string
    errorCode?: string
}

export type SystemdCommandRunner = (
    command: string,
    args: string[],
    timeoutMs: number
) => Promise<SystemdCommandRunnerResult>

let cachedProbeResult: SystemdScopeProbeResult | null = null
let inFlightProbe: Promise<SystemdScopeProbeResult> | null = null

function defaultRunCommand(
    command: string,
    args: string[],
    timeoutMs: number
): Promise<SystemdCommandRunnerResult> {
    return new Promise((resolve) => {
        execFile(
            command,
            args,
            {
                encoding: 'utf8',
                timeout: timeoutMs,
                maxBuffer: 256 * 1024
            },
            (error, stdout, stderr) => {
                if (!error) {
                    resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
                    return
                }
                const err = error as NodeJS.ErrnoException & { code?: string | number }
                const exitCode = typeof err.code === 'number' ? err.code : null
                const errorCode = typeof err.code === 'string' ? err.code : undefined
                resolve({
                    exitCode,
                    stdout: stdout ?? '',
                    stderr: stderr || err.message || '',
                    errorCode
                })
            }
        )
    })
}

function resolveTrueBinary(): string {
    if (existsSync('/bin/true')) return '/bin/true'
    if (existsSync('/usr/bin/true')) return '/usr/bin/true'
    return 'true'
}

export function isSystemdScopeDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.DUGONG_RUNNER_SYSTEMD_SCOPE?.trim().toLowerCase()
    return raw === '0' || raw === 'false' || raw === 'off' || raw === 'no'
}

/**
 * Validate systemd `MemoryHigh` / `MemoryMax` values (e.g. `8G`, `4096M`, `80%`, `infinity`).
 * Rejects zero or malformed strings so invalid env vars never break session spawning.
 */
export function parseSystemdMemoryLimit(raw: string | undefined): string | undefined {
    const trimmed = raw?.trim()
    if (!trimmed) return undefined
    if (!SYSTEMD_MEMORY_LIMIT_PATTERN.test(trimmed)) return undefined
    if (trimmed.toLowerCase() === 'infinity') return 'infinity'
    const numeric = Number.parseFloat(trimmed)
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined
    return trimmed
}

export function resolveSessionMemoryLimitsFromEnv(
    env: NodeJS.ProcessEnv = process.env
): { memoryHigh?: string; memoryMax?: string } {
    const rawHigh = env.DUGONG_SESSION_MEMORY_HIGH
    const rawMax = env.DUGONG_SESSION_MEMORY_MAX
    const memoryHigh = parseSystemdMemoryLimit(rawHigh)
    const memoryMax = parseSystemdMemoryLimit(rawMax)

    if (rawHigh?.trim() && !memoryHigh) {
        logger.debug(`[SYSTEMD SCOPE] Ignoring invalid DUGONG_SESSION_MEMORY_HIGH=${JSON.stringify(rawHigh)}`)
    }
    if (rawMax?.trim() && !memoryMax) {
        logger.debug(`[SYSTEMD SCOPE] Ignoring invalid DUGONG_SESSION_MEMORY_MAX=${JSON.stringify(rawMax)}`)
    }

    return {
        ...(memoryHigh ? { memoryHigh } : {}),
        ...(memoryMax ? { memoryMax } : {})
    }
}

/**
 * Build a collision-free transient systemd scope unit name for one session spawn.
 */
export function buildSystemdScopeName(sessionHint?: string, nonce?: string): string {
    const safeHint = (sessionHint ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, '')
        .slice(0, 48) || 'anon'
    const rawNonce = nonce ?? randomBytes(3).toString('hex')
    const safeNonce = rawNonce
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 16) || '0'
    return `${SESSION_SCOPE_PREFIX}${safeHint}-${safeNonce}.scope`
}

export function isDugongSessionScopeUnit(unitName: string | null | undefined): unitName is string {
    return typeof unitName === 'string' && SESSION_SCOPE_UNIT_PATTERN.test(unitName)
}

export function buildSystemdScopeConfig(options: {
    sessionHint?: string
    nonce?: string
    env?: NodeJS.ProcessEnv
    timeoutStopSec?: string
}): SystemdScopeConfig {
    const unitName = buildSystemdScopeName(options.sessionHint, options.nonce)
    const limits = resolveSessionMemoryLimitsFromEnv(options.env)
    const descId = (options.sessionHint?.trim() || 'session').replace(/[\r\n]+/g, ' ').slice(0, 64)
    return {
        unitName,
        ...limits,
        timeoutStopSec: options.timeoutStopSec ?? DEFAULT_SCOPE_TIMEOUT_STOP_SEC,
        description: `dugong session ${descId}`
    }
}

export function buildSystemdScopeCommand(
    command: string,
    args: string[],
    config: SystemdScopeConfig
): { command: string; args: string[] } {
    const systemdArgs = [
        '--user',
        '--scope',
        '--quiet',
        '--collect',
        `--unit=${config.unitName}`,
        '-p', 'MemoryAccounting=yes',
        '-p', `TimeoutStopSec=${config.timeoutStopSec ?? DEFAULT_SCOPE_TIMEOUT_STOP_SEC}`
    ]
    if (config.description) {
        systemdArgs.push(`--description=${config.description}`)
    }
    if (config.memoryHigh) {
        systemdArgs.push('-p', `MemoryHigh=${config.memoryHigh}`)
    }
    if (config.memoryMax) {
        systemdArgs.push('-p', `MemoryMax=${config.memoryMax}`)
    }
    systemdArgs.push('--', command, ...args)
    return {
        command: 'systemd-run',
        args: systemdArgs
    }
}

/**
 * Identify stderr emitted by `systemd-run` itself when it fails before `execvp()`ing
 * the session CLI, so the runner can transparently fall back to direct spawning.
 */
export function isSystemdScopeLauncherError(
    stderr: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null
): boolean {
    if (signal !== null || exitCode === null || exitCode === 0) {
        return false
    }
    const text = stderr.trim()
    if (!text) return false
    return (
        /Failed to connect to bus/i.test(text)
        || /Failed to create bus connection/i.test(text)
        || /Failed to start transient scope unit/i.test(text)
        || /Failed to allocate manager object/i.test(text)
        || /Failed to get unit/i.test(text)
        || /Unknown assignment:/i.test(text)
        || /Failed to parse resource value/i.test(text)
        || /Invalid unit name/i.test(text)
        || (/org\.freedesktop\.systemd1|transient scope/i.test(text) && /Access denied|Failed/i.test(text))
    )
}

/**
 * Probe whether `systemd-run --user --scope` works in the current environment.
 * Result is cached for the runner's lifetime unless invalidated or `force` is set.
 */
export async function probeSystemdUserScope(options?: {
    force?: boolean
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    runCommand?: SystemdCommandRunner
}): Promise<SystemdScopeProbeResult> {
    const targetPlatform = options?.platform ?? process.platform
    const env = options?.env ?? process.env
    const useCache = !options?.platform && !options?.env && !options?.runCommand

    if (targetPlatform !== 'linux') {
        return { available: false, reason: `unsupported platform: ${targetPlatform}` }
    }
    if (isSystemdScopeDisabledByEnv(env)) {
        return { available: false, reason: 'disabled via DUGONG_RUNNER_SYSTEMD_SCOPE' }
    }

    if (useCache && !options?.force && cachedProbeResult) {
        return cachedProbeResult
    }
    if (useCache && !options?.force && inFlightProbe) {
        return await inFlightProbe
    }

    const runner = options?.runCommand ?? defaultRunCommand
    const executeProbe = async (): Promise<SystemdScopeProbeResult> => {
        const probeUnit = `dugong-scope-probe-${process.pid}-${randomBytes(3).toString('hex')}.scope`
        const res = await runner(
            'systemd-run',
            ['--user', '--scope', '--quiet', '--collect', `--unit=${probeUnit}`, '--', resolveTrueBinary()],
            PROBE_TIMEOUT_MS
        )
        if (res.exitCode === 0) {
            return { available: true }
        }
        const detail = res.stderr.trim() || res.errorCode || `exit code ${res.exitCode ?? 'unknown'}`
        return { available: false, reason: detail }
    }

    if (!useCache) {
        return await executeProbe()
    }

    const promise = executeProbe().then((result) => {
        cachedProbeResult = result
        inFlightProbe = null
        return result
    }, (error: unknown) => {
        const result: SystemdScopeProbeResult = {
            available: false,
            reason: error instanceof Error ? error.message : String(error)
        }
        cachedProbeResult = result
        inFlightProbe = null
        return result
    })
    inFlightProbe = promise
    return await promise
}

export function invalidateSystemdScopeProbeCache(reason?: string): void {
    cachedProbeResult = reason ? { available: false, reason } : null
    inFlightProbe = null
}

export function resetSystemdScopeProbeCacheForTests(): void {
    cachedProbeResult = null
    inFlightProbe = null
}

/**
 * Parse unified cgroup v2 path (`0::<path>`) from `/proc/<pid>/cgroup` contents.
 */
export function parseLinuxCgroupV2Path(procCgroupContent: string): string | null {
    for (const rawLine of procCgroupContent.split('\n')) {
        const line = rawLine.trim()
        if (!line.startsWith('0::')) continue
        const path = line.slice(3).replace(/\s+\(deleted\)$/, '').trim()
        if (path.startsWith('/')) {
            return path
        }
    }
    return null
}

export function extractSystemdUnitFromCgroupPath(cgroupPath: string): string | null {
    const clean = cgroupPath.replace(/\s+\(deleted\)$/, '').replace(/\/+$/, '')
    const lastSlash = clean.lastIndexOf('/')
    const leaf = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean
    if (leaf.endsWith('.scope') || leaf.endsWith('.service')) {
        return leaf
    }
    return null
}

export function readProcessCgroupPath(pid: number): string | null {
    if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
        return null
    }
    try {
        return parseLinuxCgroupV2Path(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))
    } catch {
        return null
    }
}

export function readProcessSystemdScope(pid: number): { unitName: string; cgroupPath: string } | null {
    const cgroupPath = readProcessCgroupPath(pid)
    if (!cgroupPath) return null
    const unitName = extractSystemdUnitFromCgroupPath(cgroupPath)
    if (!isDugongSessionScopeUnit(unitName)) return null
    return { unitName, cgroupPath }
}

/**
 * Stop a dugong session scope unit so any detached/reparented grandchildren
 * (e.g. `tsc`, `bun test`, language servers) inside its cgroup are cleanly reaped.
 */
export async function stopSystemdScope(
    unitName: string,
    options?: { timeoutMs?: number; runCommand?: SystemdCommandRunner }
): Promise<boolean> {
    if (!isDugongSessionScopeUnit(unitName)) {
        return false
    }
    const runner = options?.runCommand ?? defaultRunCommand
    const res = await runner(
        'systemctl',
        ['--user', 'stop', unitName],
        options?.timeoutMs ?? STOP_SCOPE_TIMEOUT_MS
    )
    if (res.exitCode === 0) {
        return true
    }
    // Exit status 5 / "not loaded" means the scope already emptied and collected.
    if (res.exitCode === 5 || /not loaded|not found/i.test(res.stderr)) {
        return true
    }
    logger.debug(`[SYSTEMD SCOPE] Failed to stop ${unitName} (exit=${res.exitCode}): ${res.stderr.trim()}`)
    return false
}

export function parseCgroupMemoryEventsOom(content: string): { oomKill: number; oomGroupKill: number } {
    let oomKill = 0
    let oomGroupKill = 0
    for (const line of content.split('\n')) {
        const trimmed = line.trim()
        const oomMatch = trimmed.match(/^oom_kill\s+(\d+)$/)
        if (oomMatch) {
            oomKill = Number(oomMatch[1])
            continue
        }
        const groupMatch = trimmed.match(/^oom_group_kill\s+(\d+)$/)
        if (groupMatch) {
            oomGroupKill = Number(groupMatch[1])
        }
    }
    return { oomKill, oomGroupKill }
}

export function parseSystemdShowOomResult(output: string): {
    isOom: boolean
    result?: string
    memoryPeakBytes?: number
} {
    let result: string | undefined
    let memoryPeakBytes: number | undefined
    for (const rawLine of output.split('\n')) {
        const eq = rawLine.indexOf('=')
        if (eq === -1) continue
        const key = rawLine.slice(0, eq).trim()
        const value = rawLine.slice(eq + 1).trim()
        if (key === 'Result' && value) {
            result = value
        } else if (key === 'MemoryPeak' && /^\d+$/.test(value)) {
            const parsed = Number(value)
            if (Number.isFinite(parsed) && parsed > 0) {
                memoryPeakBytes = parsed
            }
        }
    }
    return {
        isOom: result === 'oom-kill',
        ...(result ? { result } : {}),
        ...(memoryPeakBytes !== undefined ? { memoryPeakBytes } : {})
    }
}

export function parseJournalOomEvidence(output: string): {
    isOom: boolean
    oomdKilledProcesses?: number
    memoryPeakText?: string
} {
    if (!output.trim()) {
        return { isOom: false }
    }
    const oomdMatch = output.match(/systemd-oomd killed (\d+) process/i)
    const kernelOom = /killed by the OOM killer/i.test(output)
    const failedOom = /Failed with result ['"]?oom-kill['"]?/i.test(output)
    const peakMatch = output.match(/([0-9]+(?:\.[0-9]+)?[KMGTPE]?)\s+memory peak/i)

    const isOom = Boolean(oomdMatch || kernelOom || failedOom)
    return {
        isOom,
        ...(oomdMatch ? { oomdKilledProcesses: Number(oomdMatch[1]) } : {}),
        ...(peakMatch ? { memoryPeakText: peakMatch[1] } : {})
    }
}

function formatBytesCompact(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)}M`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)}K`
    return `${bytes}B`
}

function isSafeCgroupRelativePath(cgroupPath: string): boolean {
    return cgroupPath.startsWith('/') && !cgroupPath.includes('..') && !cgroupPath.includes('\0')
}

function readCgroupMemoryEventsDefault(cgroupPath: string): string | null {
    if (!isSafeCgroupRelativePath(cgroupPath)) return null
    try {
        return readFileSync(`/sys/fs/cgroup${cgroupPath}/memory.events`, 'utf8')
    } catch {
        return null
    }
}

/**
 * Inspect Linux cgroup `memory.events`, systemd unit `Result=oom-kill`, and
 * user journal entries for a terminated session scope to classify OOM vs
 * generic unexpected `SIGKILL`.
 */
export async function detectChildExitOomReason(input: {
    unitName?: string
    cgroupPath?: string
    exitCode?: number | null
    signal?: NodeJS.Signals | null
    platform?: NodeJS.Platform
    readMemoryEvents?: (cgroupPath: string) => string | null
    runCommand?: SystemdCommandRunner
    sleep?: (ms: number) => Promise<void>
}): Promise<ChildExitOomDiagnosis> {
    const targetPlatform = input.platform ?? process.platform
    const isSigkill = input.signal === 'SIGKILL' || input.exitCode === 137

    if (targetPlatform === 'linux') {
        // 1. Direct cgroup v2 memory.events check (sub-millisecond when directory still exists)
        if (input.cgroupPath) {
            const readEvents = input.readMemoryEvents ?? readCgroupMemoryEventsDefault
            const rawEvents = readEvents(input.cgroupPath)
            if (rawEvents) {
                const { oomKill, oomGroupKill } = parseCgroupMemoryEventsOom(rawEvents)
                if (oomKill > 0 || oomGroupKill > 0) {
                    const parts = ['cgroup oom_kill']
                    if (input.unitName) parts.push(`scope=${input.unitName}`)
                    return { reason: 'oom', detail: parts.join(', ') }
                }
            }
        }

        // 2. systemd unit status & user journal (needed when --collect already removed the cgroup)
        if (isDugongSessionScopeUnit(input.unitName)) {
            const runner = input.runCommand ?? defaultRunCommand
            const show = await runner(
                'systemctl',
                ['--user', 'show', input.unitName, '-p', 'Result,MemoryPeak'],
                OOM_INSPECT_TIMEOUT_MS
            )
            const parsedShow = parseSystemdShowOomResult(show.stdout)
            if (parsedShow.isOom) {
                const parts = ['systemd oom-kill']
                if (parsedShow.memoryPeakBytes) {
                    parts.push(`peak=${formatBytesCompact(parsedShow.memoryPeakBytes)}`)
                }
                parts.push(`scope=${input.unitName}`)
                return { reason: 'oom', detail: parts.join(', ') }
            }

            const queryJournal = async () => {
                const j = await runner(
                    'journalctl',
                    ['--user', '-u', input.unitName!, '-n', '12', '--no-pager', '-o', 'cat'],
                    OOM_INSPECT_TIMEOUT_MS
                )
                return parseJournalOomEvidence(j.stdout)
            }

            let journal = await queryJournal()
            if (!journal.isOom && isSigkill) {
                const sleepFn = input.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
                await sleepFn(JOURNAL_RETRY_DELAY_MS)
                journal = await queryJournal()
            }
            if (journal.isOom) {
                const parts: string[] = []
                if (journal.oomdKilledProcesses !== undefined) {
                    parts.push(`systemd-oomd killed ${journal.oomdKilledProcesses} process(es)`)
                } else {
                    parts.push('systemd oom-kill')
                }
                if (journal.memoryPeakText) {
                    parts.push(`peak=${journal.memoryPeakText}`)
                }
                parts.push(`scope=${input.unitName}`)
                return { reason: 'oom', detail: parts.join(', ') }
            }
        }
    }

    if (isSigkill) {
        const parts = ['SIGKILL']
        if (input.unitName) parts.push(`scope=${input.unitName}`)
        return { reason: 'sigkill', detail: parts.join(', ') }
    }

    return {}
}
