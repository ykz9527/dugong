import { closeSync, openSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

export function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EPERM') return true
        return false
    }

    // On Linux, a zombie process still responds to signal 0 until reaped.
    if (process.platform === 'linux') {
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
            const closeParen = stat.lastIndexOf(')')
            if (closeParen >= 0) {
                const state = stat.slice(closeParen + 2, closeParen + 3)
                if (state === 'Z') return false
            }
        } catch {
            return false
        }
    }

    return true
}

export function spawnDetachedLogged(options: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    logPath: string
}): number {
    const fd = openSync(options.logPath, 'a')
    try {
        const child = spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            detached: true,
            stdio: ['ignore', fd, fd]
        })
        if (!child.pid) {
            throw new Error(`Failed to spawn ${options.command} ${options.args.join(' ')}`)
        }
        child.unref()
        return child.pid
    } finally {
        closeSync(fd)
    }
}

function sendSignalToGroupOrPid(pid: number, signal: NodeJS.Signals): void {
    // Detached children lead their own process group (-pid), so signalling the
    // group stops child bun/vite/chromium processes without ever calling pkill.
    if (process.platform !== 'win32') {
        try {
            process.kill(-pid, signal)
            return
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code !== 'ESRCH') {
                // Fall back to direct PID signal
            }
        }
    }
    try {
        process.kill(pid, signal)
    } catch {
        // Already gone
    }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return !isPidAlive(pid)
}

/**
 * Stop a process and its detached process group strictly by PID.
 * Never invokes pkill or matches command lines.
 */
export async function stopProcessByPid(
    pid: number | null | undefined,
    options?: { graceMs?: number; forceMs?: number }
): Promise<{ pid: number | null; wasAlive: boolean; stopped: boolean }> {
    if (!pid || !Number.isInteger(pid) || pid <= 0) {
        return { pid: null, wasAlive: false, stopped: true }
    }
    if (!isPidAlive(pid)) {
        return { pid, wasAlive: false, stopped: true }
    }

    const graceMs = options?.graceMs ?? 3_000
    const forceMs = options?.forceMs ?? 2_000

    sendSignalToGroupOrPid(pid, 'SIGTERM')
    if (await waitForPidExit(pid, graceMs)) {
        return { pid, wasAlive: true, stopped: true }
    }

    sendSignalToGroupOrPid(pid, 'SIGKILL')
    const stopped = await waitForPidExit(pid, forceMs)
    return { pid, wasAlive: true, stopped }
}

function readLogTail(logPath: string | undefined, maxChars = 1_500): string | null {
    if (!logPath) return null
    try {
        const content = readFileSync(logPath, 'utf8').trim()
        if (!content) return null
        return content.length > maxChars ? `…\n${content.slice(-maxChars)}` : content
    } catch {
        return null
    }
}

export async function waitForHttpReady(
    url: string,
    options?: {
        timeoutMs?: number
        pidToWatch?: number
        logPath?: string
        check?: (res: Response) => boolean | Promise<boolean>
    }
): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? 25_000
    const deadline = Date.now() + timeoutMs
    let lastError = 'timeout'

    while (Date.now() < deadline) {
        if (options?.pidToWatch && !isPidAlive(options.pidToWatch)) {
            const tail = readLogTail(options.logPath)
            throw new Error(
                tail
                    ? `Process ${options.pidToWatch} exited before ${url} became ready\n--- log (${options.logPath}) ---\n${tail}`
                    : `Process ${options.pidToWatch} exited before ${url} became ready`
            )
        }
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(1_500) })
            const ok = options?.check ? await options.check(res) : res.ok
            if (ok) return
            lastError = `HTTP ${res.status}`
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error)
        }
        await new Promise((resolve) => setTimeout(resolve, 200))
    }

    const tail = readLogTail(options?.logPath)
    throw new Error(
        tail
            ? `Timed out waiting for ${url} (${lastError})\n--- log (${options?.logPath}) ---\n${tail}`
            : `Timed out waiting for ${url} (${lastError})`
    )
}
