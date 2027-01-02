import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { z } from 'zod'

/**
 * Where the programs live (design §4.3), read from the JSON file named by
 * `DUGONG_DEPLOY_CONFIG`. Without it the hub does not deploy at all.
 */

const expandHome = (value: string) => value.startsWith('~/') ? `${homedir()}/${value.slice(2)}` : value
const Path = z.string().min(1).transform(expandHome)

const RunnerSchema = z.object({
    /** Shown in the step list. */
    name: z.string().min(1),
    /** ssh host; omitted: this machine. */
    host: z.string().min(1).optional(),
    unit: z.string().min(1),
    /** A path on that machine; `~/` is that machine's home. */
    binary: z.string().min(1),
    minFreeGb: z.number().nonnegative().default(2)
})
export type DeployRunnerTarget = z.infer<typeof RunnerSchema>

export const DeployConfigSchema = z.object({
    /** A dugong clone whose `origin` is the public repo. */
    repo: Path,
    branch: z.string().min(1).default('main'),
    /** Build dirs go here (`dg-build-<id>`), off the nearly full /home. */
    buildRoot: Path.default('/tmp'),
    /** Test runs get their own TMPDIR here: a stray /tmp/.git confuses tests. */
    testTmpRoot: Path.default('/var/tmp'),
    /** Sourced before `runner stop`, like a person would. */
    envFile: Path,
    hub: z.object({
        unit: z.string().min(1),
        binary: Path,
        url: z.string().url(),
        backupDir: Path,
        minFreeGb: z.number().nonnegative().default(5)
    }),
    runner: z.object({
        unit: z.string().min(1),
        /** e.g. ["~/.local/bin/dugong-local", "runner", "stop"] */
        stop: z.array(z.string().min(1)).min(1).transform((argv) => argv.map(expandHome)),
        stateFile: Path
    }),
    /** Runners on other binaries, swapped only when CLI code changed (C, D). */
    extraRunners: z.array(RunnerSchema).default([]),
    dryRun: z.object({
        port: z.number().int().positive().default(3133),
        /** LAN name the web app is reached by; the socket probe sends it as Origin. */
        lanHost: z.string().min(1).default('127.0.0.1')
    }).prefault({}),
    /** Minutes to watch after the swap: web-only changes, everything else. */
    watchMinutes: z.object({
        web: z.number().positive().default(15),
        other: z.number().positive().default(15)
    }).prefault({}),
    /** How the hub starts the deploy process; default: this executable. */
    command: z.array(z.string().min(1)).min(1).optional()
})
export type DeployConfig = z.infer<typeof DeployConfigSchema>

export function deployConfigPath(env: NodeJS.ProcessEnv = process.env): string | null {
    return env.DUGONG_DEPLOY_CONFIG?.trim() || null
}

export async function loadDeployConfig(path: string): Promise<DeployConfig> {
    const raw = JSON.parse(await fsp.readFile(path, 'utf8')) as unknown
    return DeployConfigSchema.parse(raw)
}

/** Null (with a warning) when unset or unreadable: deploys stay off. */
export async function readDeployConfig(env: NodeJS.ProcessEnv = process.env): Promise<{ path: string; config: DeployConfig } | null> {
    const path = deployConfigPath(env)
    if (!path) return null
    try {
        return { path, config: await loadDeployConfig(path) }
    } catch (error) {
        console.warn(`[deploy] ${path} is not a usable deploy config; deploys are off:`, error instanceof Error ? error.message : error)
        return null
    }
}
