import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { z } from 'zod'
import { VerifyStateSchema, type VerifyState } from './types'

export function resolveRepoRoot(): string {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export function resolveVerifyTmpBase(env: NodeJS.ProcessEnv = process.env): string {
    const custom = env.DUGONG_VERIFY_TMPDIR?.trim()
    if (custom) return resolve(custom)
    const sysTmp = env.TMPDIR?.trim()
    if (sysTmp) return join(resolve(sysTmp), 'dugong-verify')
    return join(tmpdir(), 'dugong-verify')
}

export function sanitizeInstanceName(raw: string): string {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
    if (!cleaned) {
        throw new Error(`Invalid instance name: ${JSON.stringify(raw)}`)
    }
    return cleaned.slice(0, 64)
}

/**
 * Derive a deterministic instance name per worktree/repoRoot unless the caller
 * specifies `--instance`, so concurrent worktrees on the same host never collide.
 */
export function resolveInstanceName(repoRoot: string, explicitInstance?: string): string {
    if (explicitInstance?.trim()) {
        return sanitizeInstanceName(explicitInstance)
    }
    const hash = createHash('sha256').update(resolve(repoRoot)).digest('hex').slice(0, 10)
    return `ws-${hash}`
}

export function resolveStateDir(options: {
    repoRoot: string
    instance?: string
    explicitStateDir?: string
    env?: NodeJS.ProcessEnv
}): { instance: string; stateDir: string; stateFile: string } {
    const instance = resolveInstanceName(options.repoRoot, options.instance)
    const stateDir = options.explicitStateDir?.trim()
        ? resolve(options.explicitStateDir.trim())
        : join(resolveVerifyTmpBase(options.env), instance)
    return {
        instance,
        stateDir,
        stateFile: join(stateDir, 'state.json')
    }
}

export function writeVerifyState(state: VerifyState): void {
    const validated = VerifyStateSchema.parse(state)
    const stateFile = join(validated.stateDir, 'state.json')
    mkdirSync(validated.stateDir, { recursive: true })
    writeFileSync(stateFile, `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
}

export function readVerifyState(stateDir: string): VerifyState | null {
    const stateFile = join(stateDir, 'state.json')
    if (!existsSync(stateFile)) return null
    const raw = readFileSync(stateFile, 'utf8')
    return VerifyStateSchema.parse(JSON.parse(raw))
}

export function removeVerifyStateFile(stateDir: string): void {
    rmSync(join(stateDir, 'state.json'), { force: true })
}

export function appendJsonl(filePath: string, value: unknown): void {
    mkdirSync(dirname(filePath), { recursive: true })
    appendFileSync(filePath, `${JSON.stringify(value)}\n`, 'utf8')
}

export function readJsonl<T>(filePath: string, schema: z.ZodType<T>): T[] {
    if (!existsSync(filePath)) return []
    const lines = readFileSync(filePath, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    const out: T[] = []
    for (const line of lines) {
        try {
            const parsed = schema.safeParse(JSON.parse(line))
            if (parsed.success) out.push(parsed.data)
        } catch {
            // Skip partial/corrupt trailing line
        }
    }
    return out
}

export function evidencePaths(evidenceDir: string) {
    return {
        manifest: join(evidenceDir, 'evidence.json'),
        steps: join(evidenceDir, 'steps.jsonl'),
        screenshotsIndex: join(evidenceDir, 'screenshots.jsonl'),
        screenshotsDir: join(evidenceDir, 'screenshots'),
        assertions: join(evidenceDir, 'assertions.jsonl'),
        network: join(evidenceDir, 'network.jsonl'),
        console: join(evidenceDir, 'console.jsonl'),
        doctor: join(evidenceDir, 'doctor.json')
    }
}
