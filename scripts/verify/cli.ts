#!/usr/bin/env bun
import { writeEvidenceManifest } from './evidence'
import {
    callDriver,
    DEFAULT_PILOT_USERS,
    DEFAULT_VIEWPORT,
    loadRequiredState,
    runDoctor,
    seedRunningEnvironment,
    startVerifyEnvironment,
    stopVerifyEnvironment
} from './lifecycle'
import { BUILTIN_SEED_PRESETS } from './seed'
import { resolveRepoRoot, resolveStateDir, readVerifyState } from './state'
import { isPidAlive } from './processControl'
import type { AssertionRecord, ConsoleLogEntry, NetworkLogEntry, ScreenshotRecord, VerifyMode, Viewport } from './types'

type ParsedFlags = {
    booleans: Set<string>
    values: Map<string, string[]>
    positionals: string[]
}

const VALUE_FLAGS = new Set([
    'instance',
    'state-dir',
    'evidence-dir',
    'mode',
    'pilot-users',
    'seed',
    'preset',
    'file',
    'namespace',
    'viewport',
    'timeout',
    'wait-text',
    'wait-selector',
    'wait-until',
    'workspace-user',
    'text',
    'not-text',
    'selector',
    'not-selector',
    'role',
    'name',
    'index',
    'key',
    'url',
    'title',
    'ms',
    'out',
    'status-min',
    'match',
    'limit'
])

function parseArgs(argv: string[]): ParsedFlags {
    const booleans = new Set<string>()
    const values = new Map<string, string[]>()
    const positionals: string[] = []

    const pushVal = (key: string, val: string): void => {
        const list = values.get(key) ?? []
        list.push(val)
        values.set(key, list)
    }

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]
        if (arg === '--') {
            positionals.push(...argv.slice(i + 1))
            break
        }
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=')
            if (eq >= 0) {
                pushVal(arg.slice(2, eq), arg.slice(eq + 1))
            } else {
                const key = arg.slice(2)
                if (VALUE_FLAGS.has(key)) {
                    const next = argv[i + 1]
                    if (next === undefined) {
                        throw new Error(`Flag --${key} requires a value`)
                    }
                    pushVal(key, next)
                    i += 1
                } else {
                    booleans.add(key)
                }
            }
        } else if (arg === '-h') {
            booleans.add('help')
        } else {
            positionals.push(arg)
        }
    }

    return { booleans, values, positionals }
}

function getOne(flags: ParsedFlags, key: string): string | undefined {
    const list = flags.values.get(key)
    return list && list.length > 0 ? list[list.length - 1] : undefined
}

function getAll(flags: ParsedFlags, key: string): string[] {
    return flags.values.get(key) ?? []
}

function getNumber(flags: ParsedFlags, key: string): number | undefined {
    const raw = getOne(flags, key)
    if (raw === undefined) return undefined
    const num = Number(raw)
    if (!Number.isFinite(num)) {
        throw new Error(`Flag --${key} must be a finite number, got ${JSON.stringify(raw)}`)
    }
    return num
}

function parseViewport(raw: string | undefined): Viewport {
    if (!raw) return DEFAULT_VIEWPORT
    const match = /^(\d+)x(\d+)$/i.exec(raw.trim())
    if (!match) {
        throw new Error(`Invalid --viewport ${JSON.stringify(raw)}; expected WIDTHxHEIGHT (e.g. 1440x900)`)
    }
    return { width: Number(match[1]), height: Number(match[2]) }
}

function printOutput(data: unknown, asJson: boolean, humanText?: string): void {
    if (asJson || !humanText) {
        console.log(JSON.stringify(data, null, 2))
    } else {
        console.log(humanText)
    }
}

function usageText(): string {
    return [
        'dugong-verify — isolated local hub + web + browser verification harness',
        '',
        'Usage: bun run verify -- <command> [options]',
        '   or: ./scripts/verify/dugong-verify <command> [options]',
        '',
        'Global options:',
        '  --instance <name>        Isolate state slot (defaults to worktree hash)',
        '  --state-dir <dir>        Override state directory',
        '  --json                   Emit machine-readable JSON',
        '',
        'Commands:',
        '  up                       Start isolated hub + web + browser driver',
        '    --mode dev|built       dev = Vite proxy (default), built = hub web/dist',
        `    --seed <preset>        Pre-seed DB (${BUILTIN_SEED_PRESETS.join(', ')})`,
        '    --file <json>          Pre-seed DB from JSON fixture file',
        `    --pilot-users <csv>    Pilot users (default: ${DEFAULT_PILOT_USERS.join(',')})`,
        '    --no-pilot             Disable dugong 2.0 pilot users',
        '    --evidence-dir <dir>   Override evidence output directory',
        '    --viewport <WxH>       Browser viewport (default: 1440x900)',
        '    --no-browser           Start hub + web without browser driver',
        '    --timeout <ms>         Startup timeout (default: 45000)',
        '',
        '  down                     Stop driver + web + hub by PID and clean up',
        '    --keep-evidence        Keep evidence directory when cleaning stateDir',
        '    --keep-state           Keep logs and hub home after stopping processes',
        '',
        '  status                   Show running instance URLs and process status',
        '',
        '  doctor                   Check isolation, build freshness, hub/web/browser health',
        '    --strict-build         Fail if web/dist is missing or older than source',
        '',
        '  seed [preset]            Seed isolated SQLite DB and reload hub cache',
        `    --preset <name>        ${BUILTIN_SEED_PRESETS.join(', ')}`,
        '    --file <json>          Seed from custom JSON fixture file',
        '    --reset                Reset isolated DB before seeding',
        '',
        '  goto <path-or-url>       Navigate isolated browser (refuses online ports)',
        '    --wait-text <str>      Wait for visible text after load',
        '    --wait-selector <sel>  Wait for CSS/Playwright selector after load',
        '    --workspace-user <id>  Set active workspace user in localStorage ("none" clears)',
        '    --clear-logs           Reset network & console logs before navigation',
        '    --timeout <ms>         Navigation timeout (default: 20000)',
        '',
        '  click [selector]         Click element by selector, --text, or --role/--name',
        '  fill <selector> <value>  Fill input by selector, --text, or --role/--name',
        '  press <key>              Press keyboard key (optional --selector)',
        '  wait                     Wait for --text, --selector, --url, or --ms',
        '  reload                   Reload current page',
        '',
        '  screenshot [name]        Capture PNG into evidence dir (or --out <path>)',
        '    --full-page            Capture full scrollable page',
        '    --selector <sel>       Capture specific element',
        '',
        '  assert                   Assert page state and logs; record into evidence',
        '    --text <str>           Require text visible (repeatable)',
        '    --not-text <str>       Require text absent (repeatable)',
        '    --selector <sel>       Require selector visible (repeatable)',
        '    --not-selector <sel>   Require selector absent (repeatable)',
        '    --url <substr>         Require current URL contains substring',
        '    --title <substr>       Require page title contains substring',
        '    --no-console-errors    Fail if any console.error occurred',
        '    --no-page-errors       Fail if any uncaught pageerror occurred',
        '    --no-failed-requests   Fail if any network transport error occurred',
        '    --no-server-errors     Fail if any HTTP >= 500 response occurred',
        '    --no-http-errors       Fail if any HTTP >= 400 response occurred',
        '',
        '  network-log              Inspect recorded browser network requests',
        '    --failed               Only transport failures and HTTP >= 400',
        '    --status-min <n>       Filter by minimum HTTP status',
        '    --match <substr>       Filter by URL substring',
        '    --limit <n>            Max entries to return (default: 200)',
        '    --clear                Clear recorded network log',
        '',
        '  console-log              Inspect recorded browser console & page errors',
        '    --errors               Only console.error and pageerror entries',
        '    --limit <n>            Max entries to return (default: 200)',
        '    --clear                Clear recorded console log',
        '',
        '  evidence                 Write aggregated evidence.json manifest',
        '    --out <path>           Custom output path (default: <evidenceDir>/evidence.json)'
    ].join('\n')
}

export async function runVerifyCli(argv: string[] = process.argv.slice(2)): Promise<number> {
    const flags = parseArgs(argv)
    const command = flags.positionals[0]
    const rest = flags.positionals.slice(1)
    const asJson = flags.booleans.has('json')
    const instance = getOne(flags, 'instance')
    const stateDir = getOne(flags, 'state-dir')
    const repoRoot = resolveRepoRoot()

    if (!command || command === 'help' || flags.booleans.has('help')) {
        console.log(usageText())
        return 0
    }

    switch (command) {
        case 'up': {
            const modeRaw = getOne(flags, 'mode') ?? 'dev'
            if (modeRaw !== 'dev' && modeRaw !== 'built') {
                throw new Error(`Invalid --mode ${JSON.stringify(modeRaw)}; expected dev or built`)
            }
            const pilotUsersRaw = getOne(flags, 'pilot-users')
            const pilotUsers = flags.booleans.has('no-pilot')
                ? []
                : pilotUsersRaw !== undefined
                    ? pilotUsersRaw.split(',').map((s) => s.trim()).filter(Boolean)
                    : [...DEFAULT_PILOT_USERS]

            const { state, seedResult } = await startVerifyEnvironment({
                repoRoot,
                instance,
                stateDir,
                evidenceDir: getOne(flags, 'evidence-dir'),
                mode: modeRaw as VerifyMode,
                pilotUsers,
                seedPreset: getOne(flags, 'seed') ?? getOne(flags, 'preset'),
                seedFile: getOne(flags, 'file'),
                viewport: parseViewport(getOne(flags, 'viewport')),
                withBrowser: !flags.booleans.has('no-browser'),
                allowServiceWorkers: !flags.booleans.has('block-sw'),
                timeoutMs: getNumber(flags, 'timeout')
            })

            const summary = {
                ok: true,
                instance: state.instance,
                mode: state.mode,
                hubUrl: state.hub.url,
                webUrl: state.web.url,
                hubPid: state.hub.pid,
                webPid: state.web.pid,
                driverPid: state.driver?.pid ?? null,
                browserPath: state.driver?.browserPath ?? null,
                stateDir: state.stateDir,
                evidenceDir: state.evidenceDir,
                pilotUsers: state.hub.pilotUsers,
                seed: seedResult
            }
            printOutput(
                summary,
                asJson,
                [
                    `verify instance ${state.instance} is up (${state.mode})`,
                    `  hub:      ${state.hub.url} (pid ${state.hub.pid})`,
                    `  web:      ${state.web.url}${state.web.pid ? ` (pid ${state.web.pid})` : ' (served by hub)'}`,
                    `  driver:   ${state.driver ? `${state.driver.url} (pid ${state.driver.pid})` : 'disabled'}`,
                    `  evidence: ${state.evidenceDir}`,
                    ...(seedResult ? [`  seeded:   ${seedResult.preset} (${seedResult.sessions.length} sessions, ${seedResult.tasks.length} tasks)`] : [])
                ].join('\n')
            )
            return 0
        }

        case 'down': {
            const res = await stopVerifyEnvironment({
                repoRoot,
                instance,
                stateDir,
                keepEvidence: flags.booleans.has('keep-evidence'),
                keepState: flags.booleans.has('keep-state')
            })
            printOutput(
                res,
                asJson,
                res.hadState
                    ? [
                        `verify instance ${res.instance} stopped (clean=${res.stopped})`,
                        ...res.processes.map((p) => `  ${p.name}: pid=${p.pid ?? '-'} wasAlive=${p.wasAlive} stopped=${p.stopped}`)
                    ].join('\n')
                    : `no active verify instance for ${res.instance}`
            )
            return res.stopped ? 0 : 1
        }

        case 'status': {
            const slot = resolveStateDir({ repoRoot, instance, explicitStateDir: stateDir })
            const state = readVerifyState(slot.stateDir)
            if (!state) {
                const payload = { running: false, instance: slot.instance, stateDir: slot.stateDir }
                printOutput(payload, asJson, `verify instance ${slot.instance} is not running`)
                return 0
            }
            const payload = {
                running: isPidAlive(state.hub.pid),
                instance: state.instance,
                mode: state.mode,
                hub: { url: state.hub.url, pid: state.hub.pid, alive: isPidAlive(state.hub.pid) },
                web: { url: state.web.url, pid: state.web.pid, alive: state.web.pid ? isPidAlive(state.web.pid) : isPidAlive(state.hub.pid) },
                driver: state.driver ? { url: state.driver.url, pid: state.driver.pid, alive: isPidAlive(state.driver.pid) } : null,
                stateDir: state.stateDir,
                evidenceDir: state.evidenceDir,
                seeds: state.seeds
            }
            printOutput(
                payload,
                asJson,
                [
                    `instance: ${state.instance} (${state.mode})`,
                    `  hub:    ${state.hub.url} pid=${state.hub.pid} alive=${payload.hub.alive}`,
                    `  web:    ${state.web.url} pid=${state.web.pid ?? '-'} alive=${payload.web.alive}`,
                    `  driver: ${payload.driver ? `pid=${payload.driver.pid} alive=${payload.driver.alive}` : 'disabled'}`,
                    `  evidence: ${state.evidenceDir}`
                ].join('\n')
            )
            return 0
        }

        case 'doctor': {
            const report = await runDoctor({
                repoRoot,
                instance,
                stateDir,
                strictBuild: flags.booleans.has('strict-build')
            })
            const icon = (status: string) => (status === 'pass' ? 'PASS' : status === 'warn' ? 'WARN' : 'FAIL')
            printOutput(
                report,
                asJson,
                [
                    `doctor (${report.instance}): ${report.ok ? 'OK' : 'FAILED'}`,
                    ...report.checks.map((c) => `  [${icon(c.status)}] ${c.id}: ${c.message}`)
                ].join('\n')
            )
            return report.ok ? 0 : 1
        }

        case 'seed': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const filePath = getOne(flags, 'file')
            const preset = getOne(flags, 'preset') ?? rest[0] ?? (filePath ? undefined : 'basic')
            const { seedResult } = await seedRunningEnvironment({
                state,
                preset,
                filePath,
                reset: flags.booleans.has('reset'),
                namespace: getOne(flags, 'namespace')
            })
            printOutput(
                seedResult,
                asJson,
                [
                    `seeded ${seedResult.preset} (reset=${seedResult.reset})`,
                    `  workspaceUsers: ${seedResult.workspaceUsers.map((u) => `${u.name}(${u.id})`).join(', ') || 'none'}`,
                    `  sessions:       ${seedResult.sessions.map((s) => `${s.name} -> ${s.urlPath}`).join(', ') || 'none'}`,
                    `  tasks:          ${seedResult.tasks.length}`,
                    `  bugReports:     ${seedResult.bugReports.length}`
                ].join('\n')
            )
            return 0
        }

        case 'goto': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const target = rest[0]
            if (!target) throw new Error('goto requires <path-or-url>')
            const wsUserRaw = getOne(flags, 'workspace-user')
            const workspaceUserId = wsUserRaw === undefined
                ? undefined
                : (wsUserRaw === 'none' || wsUserRaw === 'null' || wsUserRaw === '') ? null : wsUserRaw
            const res = await callDriver<{ ok: boolean; url: string; status: number | null; title: string }>(
                state,
                'POST',
                '/goto',
                {
                    target,
                    waitText: getOne(flags, 'wait-text'),
                    waitSelector: getOne(flags, 'wait-selector'),
                    waitUntil: getOne(flags, 'wait-until'),
                    timeoutMs: getNumber(flags, 'timeout'),
                    clearLogs: flags.booleans.has('clear-logs'),
                    allowExternal: flags.booleans.has('allow-external'),
                    ...(workspaceUserId !== undefined ? { workspaceUserId } : {})
                }
            )
            printOutput(res, asJson, `navigated -> ${res.url} (status=${res.status ?? '-'}, title=${JSON.stringify(res.title)})`)
            return 0
        }

        case 'click': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const res = await callDriver<{ ok: boolean; target: string; url: string }>(state, 'POST', '/click', {
                selector: getOne(flags, 'selector') ?? rest[0],
                text: getOne(flags, 'text'),
                role: getOne(flags, 'role'),
                name: getOne(flags, 'name'),
                index: getNumber(flags, 'index'),
                timeoutMs: getNumber(flags, 'timeout')
            })
            printOutput(res, asJson, `clicked ${res.target} @ ${res.url}`)
            return 0
        }

        case 'fill': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const hasFlagTarget = Boolean(getOne(flags, 'selector') || getOne(flags, 'text') || getOne(flags, 'role'))
            const selector = getOne(flags, 'selector') ?? (hasFlagTarget ? undefined : rest[0])
            const value = hasFlagTarget ? rest[0] : rest[1]
            if (value === undefined) throw new Error('fill requires <selector> <value> (or --text/--role with <value>)')
            const res = await callDriver<{ ok: boolean; target: string; url: string }>(state, 'POST', '/fill', {
                selector,
                text: getOne(flags, 'text'),
                role: getOne(flags, 'role'),
                name: getOne(flags, 'name'),
                value,
                timeoutMs: getNumber(flags, 'timeout')
            })
            printOutput(res, asJson, `filled ${res.target} @ ${res.url}`)
            return 0
        }

        case 'press': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const key = getOne(flags, 'key') ?? rest[0]
            if (!key) throw new Error('press requires <key>')
            const res = await callDriver<{ ok: boolean; key: string; url: string }>(state, 'POST', '/press', {
                key,
                selector: getOne(flags, 'selector'),
                timeoutMs: getNumber(flags, 'timeout')
            })
            printOutput(res, asJson, `pressed ${res.key} @ ${res.url}`)
            return 0
        }

        case 'wait': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const res = await callDriver<{ ok: boolean; url: string }>(state, 'POST', '/wait', {
                text: getOne(flags, 'text'),
                selector: getOne(flags, 'selector'),
                urlContains: getOne(flags, 'url'),
                ms: getNumber(flags, 'ms'),
                timeoutMs: getNumber(flags, 'timeout')
            })
            printOutput(res, asJson, `wait settled @ ${res.url}`)
            return 0
        }

        case 'reload': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const res = await callDriver<{ ok: boolean; url: string; title: string }>(state, 'POST', '/reload', {
                timeoutMs: getNumber(flags, 'timeout')
            })
            printOutput(res, asJson, `reloaded -> ${res.url}`)
            return 0
        }

        case 'screenshot': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const res = await callDriver<{ ok: boolean; screenshot: ScreenshotRecord }>(state, 'POST', '/screenshot', {
                name: rest[0],
                outPath: getOne(flags, 'out'),
                fullPage: flags.booleans.has('full-page'),
                selector: getOne(flags, 'selector')
            })
            const shot = res.screenshot
            printOutput(res, asJson, `screenshot saved: ${shot.path} (${shot.bytes} bytes, url=${shot.url})`)
            return 0
        }

        case 'assert': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const res = await callDriver<{ ok: boolean; assertion: AssertionRecord }>(state, 'POST', '/assert', {
                text: getAll(flags, 'text'),
                notText: getAll(flags, 'not-text'),
                selector: getAll(flags, 'selector'),
                notSelector: getAll(flags, 'not-selector'),
                urlContains: getOne(flags, 'url'),
                titleContains: getOne(flags, 'title'),
                noConsoleErrors: flags.booleans.has('no-console-errors'),
                noPageErrors: flags.booleans.has('no-page-errors'),
                noFailedRequests: flags.booleans.has('no-failed-requests'),
                noServerErrors: flags.booleans.has('no-server-errors'),
                noHttpErrors: flags.booleans.has('no-http-errors'),
                timeoutMs: getNumber(flags, 'timeout')
            })
            const rec = res.assertion
            printOutput(
                res,
                asJson,
                [
                    `assert ${rec.id}: ${rec.passed ? 'PASS' : 'FAIL'} (${rec.url})`,
                    ...rec.checks.map((c) =>
                        `  [${c.passed ? 'PASS' : 'FAIL'}] ${c.kind} expected=${JSON.stringify(c.expected)} actual=${JSON.stringify(c.actual)}${c.message ? ` (${c.message})` : ''}`
                    )
                ].join('\n')
            )
            return rec.passed ? 0 : 1
        }

        case 'network-log': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            if (flags.booleans.has('clear')) {
                const cleared = await callDriver<{ ok: boolean }>(state, 'POST', '/network-log/clear')
                printOutput(cleared, asJson, 'network log cleared')
                return 0
            }
            const params = new URLSearchParams()
            if (flags.booleans.has('failed')) params.set('failed', '1')
            const statusMin = getNumber(flags, 'status-min')
            if (statusMin !== undefined) params.set('statusMin', String(statusMin))
            const match = getOne(flags, 'match')
            if (match) params.set('match', match)
            const limit = getNumber(flags, 'limit')
            if (limit !== undefined) params.set('limit', String(limit))
            const qs = params.toString()
            const res = await callDriver<{
                ok: boolean
                total: number
                matched: number
                entries: NetworkLogEntry[]
            }>(state, 'GET', `/network-log${qs ? `?${qs}` : ''}`)
            printOutput(
                res,
                asJson,
                [
                    `network log (${res.matched}/${res.total}):`,
                    ...res.entries.map((e) =>
                        `  ${e.status ?? 'FAIL'} ${e.method} ${e.url}${e.durationMs !== null ? ` (${e.durationMs}ms)` : ''}${e.failure ? ` [${e.failure}]` : ''}`
                    )
                ].join('\n')
            )
            return 0
        }

        case 'console-log': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            if (flags.booleans.has('clear')) {
                const cleared = await callDriver<{ ok: boolean }>(state, 'POST', '/console-log/clear')
                printOutput(cleared, asJson, 'console log cleared')
                return 0
            }
            const params = new URLSearchParams()
            if (flags.booleans.has('errors')) params.set('errors', '1')
            const limit = getNumber(flags, 'limit')
            if (limit !== undefined) params.set('limit', String(limit))
            const qs = params.toString()
            const res = await callDriver<{
                ok: boolean
                total: number
                matched: number
                entries: ConsoleLogEntry[]
            }>(state, 'GET', `/console-log${qs ? `?${qs}` : ''}`)
            printOutput(
                res,
                asJson,
                [
                    `console log (${res.matched}/${res.total}):`,
                    ...res.entries.map((e) => `  [${e.kind}:${e.level}] ${e.text}`)
                ].join('\n')
            )
            return 0
        }

        case 'evidence': {
            const state = loadRequiredState({ repoRoot, instance, stateDir })
            const { path, manifest } = writeEvidenceManifest(state, {
                outPath: getOne(flags, 'out')
            })
            printOutput(
                { ok: manifest.summary.ok, path, manifest },
                asJson,
                [
                    `evidence written: ${path}`,
                    `  ok:          ${manifest.summary.ok}`,
                    `  screenshots: ${manifest.summary.screenshotCount}`,
                    `  assertions:  ${manifest.summary.assertionPassed} passed, ${manifest.summary.assertionFailed} failed`,
                    `  network:     ${manifest.network.total} total, ${manifest.summary.networkFailed} failed, ${manifest.summary.networkErrorStatus} >=400`,
                    `  console:     ${manifest.console.total} total, ${manifest.summary.consoleErrors} errors, ${manifest.summary.pageErrors} pageErrors`
                ].join('\n')
            )
            return manifest.summary.ok ? 0 : 1
        }

        default:
            throw new Error(`Unknown command: ${command}. Run \`dugong-verify --help\` for usage.`)
    }
}

if (import.meta.main) {
    runVerifyCli()
        .then((code) => {
            process.exit(code)
        })
        .catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            if (process.argv.includes('--json')) {
                console.error(JSON.stringify({ ok: false, error: message }, null, 2))
            } else {
                console.error(`Error: ${message}`)
            }
            process.exit(1)
        })
}
