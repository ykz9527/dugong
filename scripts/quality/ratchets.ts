import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
    compareFileFunctionGrowth,
    isFunctionGrowthTarget,
    type FunctionGrowthViolation
} from './function-growth'
import { toPosixPath } from './module-resolver'
import {
    findUnusedNewExports,
    type ChangedFilePair,
    type UnusedExportViolation
} from './unused-exports'

export const HUB_SYNC_IO_BASELINE_PATH = 'config/hub-sync-io-baseline.txt'

const HUB_SYNC_IO_HEADER = [
    '# Synchronous node:fs / node:child_process (*Sync) call counts in production hub/src/**.',
    '# Format: <count> <repo-relative-path> [# optional note]',
    '# This is a RATCHET: counts may only go DOWN, and unregistered files fail CI.',
    '# Tighten after removing calls: bun run check:ratchets --prune'
]

const SYNC_IO_MODULES = new Set(['fs', 'node:fs', 'child_process', 'node:child_process'])
const HUB_TEST_OR_DECL_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build'])

export type RatchetGateName = 'hub-sync-io' | 'function-growth' | 'unused-export'

export interface ParsedRatchetArgs {
    readonly base: string | undefined
    readonly prune: boolean
    readonly init: boolean
    readonly only: RatchetGateName | undefined
    readonly help: boolean
}

export function parseRatchetArgs(argv: readonly string[]): ParsedRatchetArgs {
    let base: string | undefined
    let prune = false
    let init = false
    let only: RatchetGateName | undefined
    let help = false

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === '-h' || arg === '--help') {
            help = true
            continue
        }
        if (arg === '--prune') {
            prune = true
            continue
        }
        if (arg === '--init') {
            init = true
            continue
        }
        if (arg.startsWith('--base=')) {
            base = arg.slice('--base='.length).trim()
            if (!base) throw new Error('Missing value for --base.')
            continue
        }
        if (arg === '--base') {
            const next = argv[index + 1]
            if (!next || next.startsWith('-')) throw new Error('Missing value for --base.')
            base = next.trim()
            index += 1
            continue
        }
        if (arg.startsWith('--only=')) {
            const value = arg.slice('--only='.length).trim()
            if (value !== 'hub-sync-io' && value !== 'function-growth' && value !== 'unused-export') {
                throw new Error(`Unknown --only gate "${value}". Valid: hub-sync-io, function-growth, unused-export`)
            }
            only = value
            continue
        }
        throw new Error(`Unknown option: ${arg}. Supported: --base <ref>, --prune, --only=<gate>, --help`)
    }

    return { base, prune, init, only, help }
}

function isRequireOfSyncIo(node: ts.Expression): boolean {
    if (!ts.isCallExpression(node)) return false
    if (!ts.isIdentifier(node.expression) || node.expression.text !== 'require') return false
    if (node.arguments.length !== 1) return false
    const arg = node.arguments[0]
    return ts.isStringLiteral(arg) && SYNC_IO_MODULES.has(arg.text)
}

function isAwaitDynamicImportOfSyncIo(node: ts.Expression): boolean {
    const inner = ts.isParenthesizedExpression(node) ? node.expression : node
    if (!ts.isAwaitExpression(inner)) return false
    const call = inner.expression
    if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) return false
    if (call.arguments.length !== 1) return false
    const arg = call.arguments[0]
    return ts.isStringLiteral(arg) && SYNC_IO_MODULES.has(arg.text)
}

function unwrapParens(node: ts.Expression): ts.Expression {
    let cur = node
    while (ts.isParenthesizedExpression(cur)) cur = cur.expression
    return cur
}

function propertyAccessName(expr: ts.Expression): string | null {
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text
    if (ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) {
        return expr.argumentExpression.text
    }
    return null
}

/**
 * Count synchronous `node:fs` / `node:child_process` (`*Sync`) calls in one TS/TSX source string.
 */
export function countHubSyncIoInSource(file: string, source: string): number {
    if (!source.includes('Sync')) return 0
    const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )
    const directSyncFns = new Set<string>()
    const namespaceIds = new Set<string>()

    const recordBindings = (name: ts.BindingName): void => {
        if (ts.isIdentifier(name)) {
            namespaceIds.add(name.text)
            return
        }
        if (ts.isObjectBindingPattern(name)) {
            for (const element of name.elements) {
                const orig = element.propertyName
                    ? ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)
                        ? element.propertyName.text
                        : null
                    : ts.isIdentifier(element.name)
                        ? element.name.text
                        : null
                if (orig?.endsWith('Sync') && ts.isIdentifier(element.name)) {
                    directSyncFns.add(element.name.text)
                }
            }
        }
    }

    const collectBindings = (node: ts.Node): void => {
        if (
            ts.isImportDeclaration(node) &&
            ts.isStringLiteral(node.moduleSpecifier) &&
            SYNC_IO_MODULES.has(node.moduleSpecifier.text)
        ) {
            const clause = node.importClause
            if (clause?.name) namespaceIds.add(clause.name.text)
            if (clause?.namedBindings) {
                if (ts.isNamespaceImport(clause.namedBindings)) {
                    namespaceIds.add(clause.namedBindings.name.text)
                } else if (ts.isNamedImports(clause.namedBindings)) {
                    for (const element of clause.namedBindings.elements) {
                        const imported = (element.propertyName ?? element.name).text
                        if (imported.endsWith('Sync')) {
                            directSyncFns.add(element.name.text)
                        }
                    }
                }
            }
        } else if (ts.isVariableDeclaration(node) && node.initializer) {
            const init = unwrapParens(node.initializer)
            if (isRequireOfSyncIo(init) || isAwaitDynamicImportOfSyncIo(init)) {
                recordBindings(node.name)
            }
        }
        ts.forEachChild(node, collectBindings)
    }

    collectBindings(sf)

    const isSyncModuleObject = (expr: ts.Expression): boolean => {
        const inner = unwrapParens(expr)
        if (ts.isIdentifier(inner) && namespaceIds.has(inner.text)) return true
        return isRequireOfSyncIo(inner) || isAwaitDynamicImportOfSyncIo(inner)
    }

    let count = 0
    const countCalls = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const callee = unwrapParens(node.expression)
            if (ts.isIdentifier(callee) && directSyncFns.has(callee.text)) {
                count += 1
            } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
                const prop = propertyAccessName(callee)
                const receiver = unwrapParens(callee.expression)
                if (prop?.endsWith('Sync') && isSyncModuleObject(receiver)) {
                    count += 1
                } else if (
                    prop === 'native' &&
                    (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
                ) {
                    const parentProp = propertyAccessName(receiver)
                    if (parentProp?.endsWith('Sync') && isSyncModuleObject(receiver.expression)) {
                        count += 1
                    }
                } else if (
                    prop === 'native' &&
                    ts.isIdentifier(receiver) &&
                    directSyncFns.has(receiver.text)
                ) {
                    count += 1
                }
            }
        }
        ts.forEachChild(node, countCalls)
    }

    countCalls(sf)
    return count
}

function listHubProductionFiles(root: string): string[] {
    const hubSrc = path.join(root, 'hub/src')
    if (!existsSync(hubSrc)) return []
    const files: string[] = []
    const stack = [hubSrc]
    while (stack.length > 0) {
        const current = stack.pop()!
        for (const entry of readdirSync(current, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) continue
            const abs = path.join(current, entry.name)
            if (entry.isDirectory()) {
                if (!IGNORE_DIRS.has(entry.name)) stack.push(abs)
                continue
            }
            if (!entry.isFile()) continue
            const rel = toPosixPath(path.relative(root, abs))
            if (/\.(?:ts|tsx)$/.test(rel) && !HUB_TEST_OR_DECL_RE.test(rel)) {
                files.push(rel)
            }
        }
    }
    return files.sort()
}

export function collectHubSyncIoCounts(root: string): Map<string, number> {
    const counts = new Map<string, number>()
    for (const rel of listHubProductionFiles(root)) {
        const source = readFileSync(path.join(root, rel), 'utf8')
        const count = countHubSyncIoInSource(rel, source)
        if (count > 0) {
            counts.set(rel, count)
        }
    }
    return counts
}

export function parseCountBaseline(text: string): {
    readonly counts: Map<string, number>
    readonly notes: Map<string, string>
} {
    const counts = new Map<string, number>()
    const notes = new Map<string, string>()
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const match = /^(\d+)\s+(\S+)(?:\s+#\s*(.+?))?\s*$/.exec(trimmed)
        if (!match) {
            throw new Error(`Invalid baseline line: "${rawLine}"`)
        }
        const count = Number(match[1])
        const file = toPosixPath(match[2])
        counts.set(file, count)
        if (match[3]) {
            notes.set(file, match[3])
        }
    }
    return { counts, notes }
}

export function formatCountBaseline(
    counts: ReadonlyMap<string, number>,
    notes: ReadonlyMap<string, string> = new Map()
): string {
    const rows = [...counts.entries()]
        .filter(([, count]) => count > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([file, count]) => {
            const note = notes.get(file)
            return note ? `${count} ${file} # ${note}` : `${count} ${file}`
        })
    return `${[...HUB_SYNC_IO_HEADER, ''].join('\n')}${rows.join('\n')}${rows.length > 0 ? '\n' : ''}`
}

export interface CountDiffEntry {
    readonly file: string
    readonly now: number
    readonly allowed: number
}

export function diffCounts(
    current: ReadonlyMap<string, number>,
    baseline: ReadonlyMap<string, number>
): {
    readonly grown: CountDiffEntry[]
    readonly shrunk: CountDiffEntry[]
} {
    const grown: CountDiffEntry[] = []
    const shrunk: CountDiffEntry[] = []
    for (const file of new Set([...current.keys(), ...baseline.keys()])) {
        const now = current.get(file) ?? 0
        const allowed = baseline.get(file) ?? 0
        if (now > allowed) {
            grown.push({ file, now, allowed })
        } else if (now < allowed) {
            shrunk.push({ file, now, allowed })
        }
    }
    const byFile = (a: CountDiffEntry, b: CountDiffEntry) =>
        a.file < b.file ? -1 : a.file > b.file ? 1 : 0
    return { grown: grown.sort(byFile), shrunk: shrunk.sort(byFile) }
}

export interface HubSyncIoCheckResult {
    readonly ok: boolean
    readonly total: number
    readonly grown: CountDiffEntry[]
    readonly shrunk: CountDiffEntry[]
    readonly pruned: boolean
    readonly messages: string[]
    readonly errors: string[]
}

export function checkHubSyncIoRatchet(
    root: string,
    options: {
        readonly baselinePath?: string
        readonly prune?: boolean
        readonly init?: boolean
    } = {}
): HubSyncIoCheckResult {
    const relBaseline = options.baselinePath ?? HUB_SYNC_IO_BASELINE_PATH
    const absBaseline = path.join(root, relBaseline)
    const current = collectHubSyncIoCounts(root)
    const total = [...current.values()].reduce((sum, n) => sum + n, 0)

    if (options.init) {
        mkdirSync(path.dirname(absBaseline), { recursive: true })
        writeFileSync(absBaseline, formatCountBaseline(current), 'utf8')
        return {
            ok: true,
            total,
            grown: [],
            shrunk: [],
            pruned: false,
            messages: [`Initialized ${relBaseline} with ${total} sync I/O call(s) across ${current.size} file(s).`],
            errors: []
        }
    }

    if (!existsSync(absBaseline)) {
        return {
            ok: false,
            total,
            grown: [],
            shrunk: [],
            pruned: false,
            messages: [],
            errors: [`Missing ${relBaseline}. Generate it with: bun run check:ratchets --init`]
        }
    }

    const { counts: baseline, notes } = parseCountBaseline(readFileSync(absBaseline, 'utf8'))
    const { grown, shrunk } = diffCounts(current, baseline)

    if (options.prune) {
        const nextBaseline = new Map<string, number>()
        for (const [file, allowed] of baseline.entries()) {
            const tightened = Math.min(allowed, current.get(file) ?? 0)
            if (tightened > 0) {
                nextBaseline.set(file, tightened)
            }
        }
        writeFileSync(absBaseline, formatCountBaseline(nextBaseline, notes), 'utf8')
        const prunedTotal = [...nextBaseline.values()].reduce((sum, n) => sum + n, 0)
        const messages = [
            `Pruned ${relBaseline} to ${prunedTotal} sync I/O call(s) across ${nextBaseline.size} file(s).`
        ]
        const errors = grown.map(
            ({ file, now, allowed }) =>
                `[hub-sync-io] ${file}: ${now} sync I/O call(s), baseline allows ${allowed} (--prune never raises counts).`
        )
        return {
            ok: grown.length === 0,
            total: prunedTotal,
            grown,
            shrunk,
            pruned: true,
            messages,
            errors
        }
    }

    const errors: string[] = []
    for (const { file, now, allowed } of grown) {
        errors.push(
            `[hub-sync-io] ${file}: ${now} sync I/O call(s), baseline allows ${allowed}. Prefer node:fs/promises or async spawn.`
        )
    }
    for (const { file, now, allowed } of shrunk) {
        errors.push(
            `[hub-sync-io] ${file}: dropped to ${now} (baseline ${allowed}). Run \`bun run check:ratchets --prune\` to tighten the baseline.`
        )
    }

    return {
        ok: errors.length === 0,
        total,
        grown,
        shrunk,
        pruned: false,
        messages:
            errors.length === 0
                ? [`hub-sync-io OK — ${total} grandfathered sync I/O call(s) across ${current.size} file(s).`]
                : [],
        errors
    }
}

function runGit(root: string, args: readonly string[]): string | null {
    try {
        return execFileSync('git', args, {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: 32 * 1024 * 1024
        })
    } catch {
        return null
    }
}

export function loadChangedTsFilePairs(root: string, baseRef: string): ChangedFilePair[] {
    if (runGit(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]) === null) {
        throw new Error(`Cannot resolve git base ref: ${baseRef}`)
    }
    const mergeBase = runGit(root, ['merge-base', 'HEAD', baseRef])?.trim() || baseRef
    const changedPaths = new Set<string>()

    const diffOut = runGit(root, ['diff', '--name-only', '-z', mergeBase])
    if (diffOut) {
        for (const item of diffOut.split('\0')) {
            if (item) changedPaths.add(toPosixPath(item))
        }
    }
    const untrackedOut = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    if (untrackedOut) {
        for (const item of untrackedOut.split('\0')) {
            if (item && !item.endsWith('/')) changedPaths.add(toPosixPath(item))
        }
    }

    const pairs: ChangedFilePair[] = []
    for (const file of [...changedPaths].sort()) {
        if (!/\.(?:ts|tsx)$/.test(file)) continue
        const abs = path.join(root, file)
        if (!existsSync(abs)) continue
        const headSource = readFileSync(abs, 'utf8')
        const baseSource = runGit(root, ['show', `${mergeBase}:${file}`])
        pairs.push({ file, baseSource, headSource })
    }
    return pairs
}

export interface RatchetRunSummary {
    readonly ok: boolean
    readonly messages: string[]
    readonly errors: string[]
    readonly functionGrowthViolations: FunctionGrowthViolation[]
    readonly unusedExportViolations: UnusedExportViolation[]
}

export function runAllRatchets(
    root: string,
    args: ParsedRatchetArgs
): RatchetRunSummary {
    const messages: string[] = []
    const errors: string[] = []
    const functionGrowthViolations: FunctionGrowthViolation[] = []
    const unusedExportViolations: UnusedExportViolation[] = []

    const runHubSyncIo = !args.only || args.only === 'hub-sync-io'
    if (runHubSyncIo) {
        const res = checkHubSyncIoRatchet(root, { prune: args.prune, init: args.init })
        messages.push(...res.messages)
        errors.push(...res.errors)
    }

    if (args.base) {
        const pairs = loadChangedTsFilePairs(root, args.base)

        if (!args.only || args.only === 'function-growth') {
            let checkedFiles = 0
            for (const pair of pairs) {
                if (!isFunctionGrowthTarget(pair.file)) continue
                checkedFiles += 1
                const violations = compareFileFunctionGrowth(
                    pair.file,
                    pair.baseSource,
                    pair.headSource
                )
                functionGrowthViolations.push(...violations)
            }
            if (functionGrowthViolations.length === 0) {
                messages.push(`function-growth OK — checked ${checkedFiles} changed TS/TSX file(s) against ${args.base}.`)
            } else {
                for (const v of functionGrowthViolations) {
                    errors.push(`[function-growth] ${v.message}`)
                }
            }
        }

        if (!args.only || args.only === 'unused-export') {
            const violations = findUnusedNewExports(root, pairs)
            unusedExportViolations.push(...violations)
            if (violations.length === 0) {
                messages.push(`unused-export OK — no unreferenced new exports against ${args.base}.`)
            } else {
                for (const v of violations) {
                    errors.push(`[unused-export] ${v.message}`)
                }
            }
        }
    } else if (args.only === 'function-growth' || args.only === 'unused-export') {
        throw new Error(`--only=${args.only} requires --base <ref>.`)
    }

    return {
        ok: errors.length === 0,
        messages,
        errors,
        functionGrowthViolations,
        unusedExportViolations
    }
}

export function main(
    argv: readonly string[] = process.argv.slice(2),
    root: string = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
): number {
    let parsed: ParsedRatchetArgs
    try {
        parsed = parseRatchetArgs(argv)
    } catch (error) {
        console.error(`check:ratchets: ${error instanceof Error ? error.message : String(error)}`)
        return 1
    }

    if (parsed.help) {
        console.log(
            [
                'Usage: bun run check:ratchets [--base <ref>] [--prune] [--only=<gate>]',
                'Gates:',
                '  hub-sync-io      Baseline ratchet for node:fs & node:child_process *Sync calls in hub/src/**',
                '  function-growth  Incremental TS AST gate on function lines (>200/+25), branches (>40/+5), params (>7/+1) (requires --base)',
                '  unused-export    Incremental gate verifying newly introduced named exports have >=1 production caller (requires --base)'
            ].join('\n')
        )
        return 0
    }

    try {
        const result = runAllRatchets(root, parsed)
        for (const msg of result.messages) {
            console.log(msg)
        }
        for (const err of result.errors) {
            console.error(err)
        }
        return result.ok ? 0 : 1
    } catch (error) {
        console.error(`check:ratchets: ${error instanceof Error ? error.message : String(error)}`)
        return 1
    }
}

if (import.meta.main) {
    process.exit(main())
}
