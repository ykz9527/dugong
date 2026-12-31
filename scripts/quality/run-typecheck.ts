import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface TypecheckProject {
    readonly name: string
    readonly cwd: string
    readonly tsconfig: string
}

export interface TypecheckResult {
    readonly project: TypecheckProject
    readonly exitCode: number
    readonly durationMs: number
    readonly stdout: string
    readonly stderr: string
}

export interface ParsedTypecheckArgs {
    readonly filters: string[]
    readonly help: boolean
}

export type ProjectRunner = (
    project: TypecheckProject,
    root: string
) => Promise<TypecheckResult>

export const TYPECHECK_PROJECTS: readonly TypecheckProject[] = [
    { name: 'shared', cwd: 'shared', tsconfig: 'tsconfig.json' },
    { name: 'cli', cwd: 'cli', tsconfig: 'tsconfig.json' },
    { name: 'hub', cwd: 'hub', tsconfig: 'tsconfig.json' },
    { name: 'web', cwd: 'web', tsconfig: 'tsconfig.json' },
    { name: 'relay', cwd: 'relay', tsconfig: 'tsconfig.json' },
    { name: 'verify', cwd: '.', tsconfig: 'scripts/verify/tsconfig.json' }
] as const

const VALID_PROJECT_NAMES = TYPECHECK_PROJECTS.map((project) => project.name)

export function parseTypecheckArgs(argv: readonly string[]): ParsedTypecheckArgs {
    const filters: string[] = []
    let help = false

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === '-h' || arg === '--help') {
            help = true
            continue
        }
        if (arg.startsWith('--filter=')) {
            const raw = arg.slice('--filter='.length)
            addFilterValues(raw, filters)
            continue
        }
        if (arg === '--filter') {
            const next = argv[index + 1]
            if (!next || next.startsWith('-')) {
                throw new Error('Missing value for --filter. Expected one or more package names.')
            }
            addFilterValues(next, filters)
            index += 1
            continue
        }
        throw new Error(`Unknown option: ${arg}. Supported options: --filter=<pkg>, --help`)
    }

    return { filters, help }
}

function addFilterValues(raw: string, out: string[]): void {
    const parts = raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    if (parts.length === 0) {
        throw new Error(`Empty --filter value. Valid packages: ${VALID_PROJECT_NAMES.join(', ')}`)
    }
    for (const part of parts) {
        if (!VALID_PROJECT_NAMES.includes(part)) {
            throw new Error(
                `Unknown typecheck package "${part}". Valid packages: ${VALID_PROJECT_NAMES.join(', ')}`
            )
        }
        if (!out.includes(part)) {
            out.push(part)
        }
    }
}

export function selectTypecheckProjects(
    filters: readonly string[],
    projects: readonly TypecheckProject[] = TYPECHECK_PROJECTS
): TypecheckProject[] {
    if (filters.length === 0) {
        return [...projects]
    }
    const allowed = new Set(filters)
    return projects.filter((project) => allowed.has(project.name))
}

export function resolveTscCommand(
    project: TypecheckProject,
    root: string
): { cmd: string[]; cwd: string } {
    const binName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
    const localBin = join(root, 'node_modules', '.bin', binName)
    const cwd = resolve(root, project.cwd)
    if (existsSync(localBin)) {
        return {
            cmd: [localBin, '--noEmit', '-p', project.tsconfig],
            cwd
        }
    }
    return {
        cmd: ['bunx', 'tsc', '--noEmit', '-p', project.tsconfig],
        cwd
    }
}

export async function runSingleTypecheckProject(
    project: TypecheckProject,
    root: string
): Promise<TypecheckResult> {
    const startedAt = performance.now()
    const { cmd, cwd } = resolveTscCommand(project, root)
    const proc = Bun.spawn({
        cmd,
        cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe'
    })
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
    ])
    return {
        project,
        exitCode,
        durationMs: Math.round(performance.now() - startedAt),
        stdout,
        stderr
    }
}

export interface RunTypecheckSummary {
    readonly results: TypecheckResult[]
    readonly wallMs: number
    readonly sumMs: number
    readonly failed: TypecheckResult[]
}

export async function runTypecheckProjects(options: {
    readonly root: string
    readonly projects: readonly TypecheckProject[]
    readonly runner?: ProjectRunner
}): Promise<RunTypecheckSummary> {
    const runner = options.runner ?? runSingleTypecheckProject
    const startedAt = performance.now()
    const results = await Promise.all(
        options.projects.map((project) => runner(project, options.root))
    )
    const wallMs = Math.round(performance.now() - startedAt)
    const sumMs = results.reduce((acc, item) => acc + item.durationMs, 0)
    const failed = results.filter((item) => item.exitCode !== 0)
    return { results, wallMs, sumMs, failed }
}

function formatDuration(ms: number): string {
    return `${(ms / 1000).toFixed(2)}s`
}

export function formatTypecheckReport(summary: RunTypecheckSummary): {
    readonly stdout: string
    readonly stderr: string
} {
    const nameWidth = Math.max(8, ...summary.results.map((item) => item.project.name.length))
    const lines = summary.results.map((item) => {
        const status = item.exitCode === 0 ? 'PASS' : 'FAIL'
        const name = item.project.name.padEnd(nameWidth)
        return `  ${status}  ${name}  ${formatDuration(item.durationMs)}`
    })
    const speedup = summary.wallMs > 0 ? (summary.sumMs / summary.wallMs).toFixed(2) : '1.00'
    lines.push(
        `Typecheck ${summary.failed.length === 0 ? 'passed' : 'failed'} (${summary.results.length - summary.failed.length}/${summary.results.length}) in ${formatDuration(summary.wallMs)} wall (${formatDuration(summary.sumMs)} cumulative, ${speedup}x)`
    )

    const errorBlocks: string[] = []
    for (const item of summary.failed) {
        const combined = [item.stdout.trim(), item.stderr.trim()].filter(Boolean).join('\n')
        errorBlocks.push(
            `=== typecheck:${item.project.name} failed (exit ${item.exitCode}) ===\n${combined || '(no compiler output)'}`
        )
    }

    return {
        stdout: `${lines.join('\n')}\n`,
        stderr: errorBlocks.length > 0 ? `${errorBlocks.join('\n\n')}\n` : ''
    }
}

export async function main(
    argv: readonly string[] = process.argv.slice(2),
    root: string = resolve(fileURLToPath(new URL('../..', import.meta.url)))
): Promise<number> {
    let parsed: ParsedTypecheckArgs
    try {
        parsed = parseTypecheckArgs(argv)
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        return 1
    }

    if (parsed.help) {
        console.log(
            [
                'Usage: bun run scripts/quality/run-typecheck.ts [--filter=<pkg>[,<pkg>...]]',
                `Packages: ${VALID_PROJECT_NAMES.join(', ')}`
            ].join('\n')
        )
        return 0
    }

    const projects = selectTypecheckProjects(parsed.filters)
    const summary = await runTypecheckProjects({ root, projects })
    const report = formatTypecheckReport(summary)
    if (report.stderr) {
        process.stderr.write(report.stderr)
    }
    process.stdout.write(report.stdout)
    return summary.failed.length === 0 ? 0 : 1
}

if (import.meta.main) {
    process.exit(await main())
}
