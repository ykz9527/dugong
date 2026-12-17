import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import type { TaskHandoffCheck, TaskHandoffEvidence } from '@hapi/protocol'
import { buildHandoffPayload, submitTaskHandoff } from '@/claude/utils/handoffTools'
import type { CommandContext, CommandDefinition } from './types'

function printHelp(): void {
    console.log([
        'Usage: dugong handoff submit [options]',
        '',
        'Submit a structured handoff card for the current task session.',
        '',
        'Options:',
        '  --session <id>          Session id (defaults to $DUGONG_SESSION_ID)',
        '  --change <text>         Change bullet (repeatable)',
        '  --check <status:text>   Check entry: pass:..., question:..., or fail:... (repeatable)',
        '  --evidence-dir <dir>    dugong-verify evidence directory containing evidence.json',
        '  --screenshot <path>     Local PNG/JPEG/WebP screenshot path (repeatable)',
        '  --head-sha <sha>        Git HEAD commit SHA',
        '  --json <file|->         Read JSON payload ({ changes, checks, evidence, screenshotPaths, evidenceDir, headSha })',
        '  -h, --help              Show this help'
    ].join('\n'))
}

function parseCheckArg(raw: string): TaskHandoffCheck {
    const match = /^(pass|question|fail):(.+)$/s.exec(raw.trim())
    if (!match) {
        return { status: 'pass', text: raw.trim() }
    }
    return { status: match[1] as TaskHandoffCheck['status'], text: match[2].trim() }
}

async function readJsonSource(source: string): Promise<Record<string, unknown>> {
    const text = source === '-'
        ? await new Response(Bun.stdin.stream()).text()
        : await readFile(source, 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('JSON input must be an object')
    }
    return parsed as Record<string, unknown>
}

export async function runHandoffCommand(args: string[]): Promise<void> {
    const sub = args[0]
    if (!sub || sub === '-h' || sub === '--help') {
        printHelp()
        return
    }
    if (sub !== 'submit') {
        console.error(chalk.red('Error:'), `Unknown handoff subcommand "${sub}". Use "dugong handoff submit".`)
        process.exit(1)
    }

    let sessionId = process.env.DUGONG_SESSION_ID?.trim() || ''
    let headSha: string | undefined
    let evidenceDir: string | undefined
    let jsonSource: string | undefined
    const changes: string[] = []
    const checks: TaskHandoffCheck[] = []
    const screenshotPaths: string[] = []

    const rest = args.slice(1)
    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]
        const next = () => {
            if (i + 1 >= rest.length) throw new Error(`Missing value for ${arg}`)
            i += 1
            return rest[i]
        }
        switch (arg) {
            case '-h':
            case '--help':
                printHelp()
                return
            case '--session':
                sessionId = next().trim()
                break
            case '--change':
                changes.push(next())
                break
            case '--check':
                checks.push(parseCheckArg(next()))
                break
            case '--evidence-dir':
                evidenceDir = next()
                break
            case '--screenshot':
                screenshotPaths.push(next())
                break
            case '--head-sha':
                headSha = next().trim()
                break
            case '--json':
                jsonSource = next()
                break
            default:
                throw new Error(`Unknown option: ${arg}`)
        }
    }

    let evidence: TaskHandoffEvidence[] | undefined
    if (jsonSource) {
        const doc = await readJsonSource(jsonSource)
        if (typeof doc.sessionId === 'string' && !sessionId) sessionId = doc.sessionId
        if (typeof doc.headSha === 'string' && !headSha) headSha = doc.headSha
        if (typeof doc.evidenceDir === 'string' && !evidenceDir) evidenceDir = doc.evidenceDir
        if (Array.isArray(doc.changes)) changes.push(...doc.changes.filter((v): v is string => typeof v === 'string'))
        if (Array.isArray(doc.checks)) checks.push(...(doc.checks as TaskHandoffCheck[]))
        if (Array.isArray(doc.evidence)) evidence = doc.evidence as TaskHandoffEvidence[]
        if (Array.isArray(doc.screenshotPaths)) {
            screenshotPaths.push(...doc.screenshotPaths.filter((v): v is string => typeof v === 'string'))
        }
    }

    if (!sessionId) {
        throw new Error('Missing session id: set DUGONG_SESSION_ID or pass --session <id>')
    }
    if (changes.length === 0) {
        throw new Error('At least one --change (or JSON changes[]) is required')
    }

    const payload = await buildHandoffPayload({
        sessionId,
        headSha,
        changes,
        checks,
        evidence,
        screenshotPaths,
        evidenceDir
    })
    const handoff = await submitTaskHandoff(payload)
    console.log(JSON.stringify({ ok: true, handoff }, null, 2))
}

export const handoffCommand: CommandDefinition = {
    name: 'handoff',
    requiresRuntimeAssets: false,
    run: async (context: CommandContext) => {
        try {
            await runHandoffCommand(context.commandArgs)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error))
            process.exit(1)
        }
    }
}
