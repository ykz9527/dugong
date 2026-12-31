import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    extractImportSpecifiers,
    extractTopLevelExportNames,
    loadWorkspaceAliases,
    moduleKey,
    resolveImportSpecifier,
    toPosixPath,
    type WorkspaceAliases
} from './module-resolver'

const UNIT_TEST_FILE_RE = /\.test\.tsx?$/
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.vitepress'])

export interface ParsedTestTargetsArgs {
    readonly files: string[]
    readonly base: string | undefined
    readonly json: boolean
    readonly help: boolean
}

export function parseTestTargetsArgs(argv: readonly string[]): ParsedTestTargetsArgs {
    const files: string[] = []
    let base: string | undefined
    let json = false
    let help = false

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === '-h' || arg === '--help') {
            help = true
            continue
        }
        if (arg === '--json') {
            json = true
            continue
        }
        if (arg.startsWith('--base=')) {
            base = arg.slice('--base='.length).trim()
            if (!base) {
                throw new Error('Missing value for --base.')
            }
            continue
        }
        if (arg === '--base') {
            const next = argv[index + 1]
            if (!next || next.startsWith('-')) {
                throw new Error('Missing value for --base.')
            }
            base = next.trim()
            index += 1
            continue
        }
        if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}. Supported options: --base <ref>, --json, --help`)
        }
        files.push(arg)
    }

    if (files.length > 0 && base !== undefined) {
        throw new Error('Specify either file paths or --base <ref>, not both.')
    }

    return { files, base, json, help }
}

export function isUnitTestFile(relPath: string): boolean {
    return UNIT_TEST_FILE_RE.test(toPosixPath(relPath))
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

function gitRefExists(root: string, ref: string): boolean {
    return runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null
}

export function resolveBaseRef(root: string, explicitBase?: string): string {
    if (explicitBase !== undefined) {
        if (!gitRefExists(root, explicitBase)) {
            throw new Error(`Cannot resolve git base ref: ${explicitBase}`)
        }
        const mergeBase = runGit(root, ['merge-base', 'HEAD', explicitBase])?.trim()
        return mergeBase || explicitBase
    }

    for (const candidate of ['origin/main', 'main']) {
        if (gitRefExists(root, candidate)) {
            const mergeBase = runGit(root, ['merge-base', 'HEAD', candidate])?.trim()
            if (mergeBase) return mergeBase
        }
    }
    if (gitRefExists(root, 'HEAD')) {
        return 'HEAD'
    }
    throw new Error('Cannot determine git base ref (tried origin/main, main, HEAD).')
}

export function collectGitChangedFiles(root: string, explicitBase?: string): string[] {
    const baseRef = resolveBaseRef(root, explicitBase)
    const changed = new Set<string>()

    const diffOut = runGit(root, ['diff', '--name-only', '-z', baseRef])
    if (diffOut) {
        for (const entry of diffOut.split('\0')) {
            if (entry) changed.add(toPosixPath(entry))
        }
    }

    const untrackedOut = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    if (untrackedOut) {
        for (const entry of untrackedOut.split('\0')) {
            if (entry && !entry.endsWith('/')) changed.add(toPosixPath(entry))
        }
    }

    return [...changed].sort()
}

function walkTestFiles(root: string): string[] {
    const found: string[] = []
    const stack: string[] = [root]
    while (stack.length > 0) {
        const current = stack.pop()!
        let entries
        try {
            entries = readdirSync(current, { withFileTypes: true })
        } catch {
            continue
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const abs = path.join(current, entry.name)
            if (entry.isDirectory()) {
                if (!IGNORE_DIRS.has(entry.name)) {
                    stack.push(abs)
                }
                continue
            }
            if (!entry.isFile()) continue
            const rel = toPosixPath(path.relative(root, abs))
            if (isUnitTestFile(rel)) {
                found.push(rel)
            }
        }
    }
    return found.sort()
}

export function listAllUnitTestFiles(root: string): string[] {
    const gitOut = runGit(root, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        '*.test.ts',
        '*.test.tsx'
    ])
    if (gitOut !== null) {
        const files = new Set<string>()
        for (const entry of gitOut.split('\0')) {
            if (!entry) continue
            const normalized = toPosixPath(entry)
            if (isUnitTestFile(normalized) && existsSync(path.join(root, normalized))) {
                files.add(normalized)
            }
        }
        return [...files].sort()
    }
    return walkTestFiles(root)
}

function normalizeExplicitInput(root: string, cwd: string, input: string): string {
    const absFromCwd = path.resolve(cwd, input)
    const absFromRoot = path.resolve(root, input)
    const chosen = existsSync(absFromCwd) ? absFromCwd : absFromRoot
    const rel = toPosixPath(path.relative(root, chosen))
    if (
        rel.startsWith('../') ||
        path.isAbsolute(rel) ||
        !statSync(chosen, { throwIfNoEntry: false })?.isFile()
    ) {
        throw new Error(`Expected an existing file inside this repository: ${input}`)
    }
    return rel
}

function collectSharedBarrelSymbols(
    root: string,
    targetKeys: ReadonlySet<string>,
    aliases: WorkspaceAliases
): Set<string> | null {
    const indexPath = path.join(root, 'shared/src/index.ts')
    if (!existsSync(indexPath)) return null

    const indexSource = readFileSync(indexPath, 'utf8')
    const reExportedTargets: string[] = []
    for (const entry of extractImportSpecifiers(indexSource)) {
        if (!entry.isReExport) continue
        const resolved = resolveImportSpecifier('shared/src/index.ts', entry.specifier, aliases)
        if (!resolved) continue
        if (targetKeys.has(moduleKey(resolved))) {
            const candidateTs = resolved.endsWith('.ts') ? resolved : `${resolved}.ts`
            if (existsSync(path.join(root, candidateTs))) {
                reExportedTargets.push(candidateTs)
            }
        }
    }

    if (reExportedTargets.length === 0) return null

    const symbols = new Set<string>()
    for (const file of reExportedTargets) {
        const text = readFileSync(path.join(root, file), 'utf8')
        for (const name of extractTopLevelExportNames(text)) {
            symbols.add(name)
        }
    }
    return symbols
}

export function findDirectTestTargets(
    root: string,
    inputFiles: readonly string[],
    options: { readonly testFiles?: readonly string[] } = {}
): string[] {
    const normalizedInputs = inputFiles.map(toPosixPath).filter(Boolean)
    if (normalizedInputs.length === 0) return []

    const selected = new Set<string>()
    const sourceTargets: string[] = []

    for (const file of normalizedInputs) {
        if (isUnitTestFile(file)) {
            if (existsSync(path.join(root, file))) {
                selected.add(file)
            }
        } else {
            sourceTargets.push(file)
        }
    }

    if (sourceTargets.length === 0) {
        return [...selected].sort()
    }

    const aliases = loadWorkspaceAliases(root)
    const targetKeys = new Set(sourceTargets.map(moduleKey))
    const sharedBarrelKey = moduleKey('shared/src/index.ts')
    const sharedBarrelDirectlyChanged = targetKeys.has(sharedBarrelKey)
    const sharedBarrelSymbols = sharedBarrelDirectlyChanged
        ? null
        : collectSharedBarrelSymbols(root, targetKeys, aliases)

    const allTests = options.testFiles ? [...options.testFiles] : listAllUnitTestFiles(root)

    for (const testFile of allTests) {
        if (selected.has(testFile)) continue
        const abs = path.join(root, testFile)
        if (!existsSync(abs)) continue
        const source = readFileSync(abs, 'utf8')
        const imports = extractImportSpecifiers(source)
        for (const item of imports) {
            const resolved = resolveImportSpecifier(testFile, item.specifier, aliases)
            if (!resolved) continue
            const resolvedKey = moduleKey(resolved)
            if (targetKeys.has(resolvedKey)) {
                selected.add(testFile)
                break
            }
            if (sharedBarrelSymbols && resolvedKey === sharedBarrelKey) {
                if (
                    item.namedBindings === null ||
                    item.namedBindings.some((name) => sharedBarrelSymbols.has(name))
                ) {
                    selected.add(testFile)
                    break
                }
            }
        }
    }

    return [...selected].sort()
}

export function main(
    argv: readonly string[] = process.argv.slice(2),
    root: string = resolveDefaultRoot(),
    cwd: string = process.cwd()
): number {
    let parsed: ParsedTestTargetsArgs
    try {
        parsed = parseTestTargetsArgs(argv)
    } catch (error) {
        console.error(`test:targets: ${error instanceof Error ? error.message : String(error)}`)
        return 1
    }

    if (parsed.help) {
        console.log(
            [
                'Usage: bun run test:targets [file ...] [--base <ref>] [--json]',
                'Finds *.test.{ts,tsx} files directly affected by the given or git-changed files using static imports.'
            ].join('\n')
        )
        return 0
    }

    try {
        const inputs = parsed.files.length > 0
            ? parsed.files.map((file) => normalizeExplicitInput(root, cwd, file))
            : collectGitChangedFiles(root, parsed.base)
        const targets = findDirectTestTargets(root, inputs)
        if (parsed.json) {
            console.log(JSON.stringify(targets))
        } else {
            console.log(targets.length > 0 ? targets.join('\n') : 'No direct unit tests selected.')
        }
        return 0
    } catch (error) {
        console.error(`test:targets: ${error instanceof Error ? error.message : String(error)}`)
        return 1
    }
}

function resolveDefaultRoot(): string {
    return path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
}

if (import.meta.main) {
    process.exit(main())
}
