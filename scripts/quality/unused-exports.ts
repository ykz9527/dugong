import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import {
    WORKSPACE_PACKAGES,
    extractImportSpecifiers,
    loadWorkspaceAliases,
    moduleKey,
    resolveImportSpecifier,
    stripComments,
    toPosixPath,
    type WorkspaceAliases
} from './module-resolver'

export interface NamedExportInfo {
    readonly name: string
    readonly line: number
    readonly exempt: boolean
}

export interface UnusedExportViolation {
    readonly file: string
    readonly line: number
    readonly name: string
    readonly message: string
}

const EXEMPT_COMMENT_RE = /unused-export-ok:\s*\S+/
const INTENTIONAL_TEST_EXPORT_RE = /(?:ForTests?|ForTesting)$/
const SKIP_SOURCE_PATH_RE =
    /\.(?:test|spec)\.tsx?$|\.d\.ts$|(?:^|\/)(?:testing|fixtures|__fixtures__|__tests__|testSupport|testHelpers)\/|embeddedAssets\.(?:generated|bun)\.ts$/
const ENTRYPOINT_PATH_RE =
    /^(?:cli|hub|web|shared|relay)\/src\/index\.tsx?$|^hub\/src\/startHub\.ts$|^web\/src\/main\.tsx$/
const PROD_PACKAGE_SRC_RE = /^(?:cli|hub|web|shared|relay)\/src\/.*\.tsx?$/
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage'])

export function isUnusedExportTarget(relPath: string): boolean {
    const normalized = toPosixPath(relPath)
    if (!PROD_PACKAGE_SRC_RE.test(normalized)) return false
    if (SKIP_SOURCE_PATH_RE.test(normalized)) return false
    if (ENTRYPOINT_PATH_RE.test(normalized)) return false
    return true
}

function isProductionReaderFile(relPath: string): boolean {
    const normalized = toPosixPath(relPath)
    if (!PROD_PACKAGE_SRC_RE.test(normalized)) return false
    return !SKIP_SOURCE_PATH_RE.test(normalized)
}

function hasExportModifier(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false
    const modifiers = ts.getModifiers(node)
    if (!modifiers) return false
    return (
        modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        !modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
}

function hasExemptComment(sourceFile: ts.SourceFile, node: ts.Node): boolean {
    const start = node.getStart(sourceFile)
    const lineIdx = sourceFile.getLineAndCharacterOfPosition(start).line
    const lines = sourceFile.text.split(/\r?\n/)
    if (lines[lineIdx] && EXEMPT_COMMENT_RE.test(lines[lineIdx])) return true
    if (lineIdx > 0 && lines[lineIdx - 1] && EXEMPT_COMMENT_RE.test(lines[lineIdx - 1])) return true
    const leading = ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []
    for (const range of leading) {
        if (EXEMPT_COMMENT_RE.test(sourceFile.text.slice(range.pos, range.end))) {
            return true
        }
    }
    return false
}

function collectBindingNames(binding: ts.BindingName, out: string[]): void {
    if (ts.isIdentifier(binding)) {
        out.push(binding.text)
        return
    }
    for (const element of binding.elements) {
        if (ts.isOmittedExpression(element)) continue
        collectBindingNames(element.name, out)
    }
}

export function extractNamedExports(file: string, source: string): NamedExportInfo[] {
    const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )
    const results: NamedExportInfo[] = []
    const seen = new Set<string>()

    const record = (name: string, node: ts.Node, stmt: ts.Statement): void => {
        if (!name || name === 'default' || seen.has(name)) return
        seen.add(name)
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        results.push({
            name,
            line,
            exempt: hasExemptComment(sourceFile, stmt) || hasExemptComment(sourceFile, node)
        })
    }

    for (const stmt of sourceFile.statements) {
        if (
            (ts.isFunctionDeclaration(stmt) ||
                ts.isClassDeclaration(stmt) ||
                ts.isInterfaceDeclaration(stmt) ||
                ts.isTypeAliasDeclaration(stmt) ||
                ts.isEnumDeclaration(stmt)) &&
            hasExportModifier(stmt) &&
            stmt.name
        ) {
            record(stmt.name.text, stmt.name, stmt)
            continue
        }
        if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
                const names: string[] = []
                collectBindingNames(decl.name, names)
                for (const name of names) {
                    record(name, decl, stmt)
                }
            }
            continue
        }
        if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const spec of stmt.exportClause.elements) {
                record(spec.name.text, spec, stmt)
            }
        }
    }

    return results
}

function listProductionFiles(root: string): string[] {
    const found: string[] = []
    for (const pkg of WORKSPACE_PACKAGES) {
        const srcDir = path.join(root, pkg, 'src')
        if (!existsSync(srcDir)) continue
        const stack = [srcDir]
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
                    if (!IGNORE_DIRS.has(entry.name)) stack.push(abs)
                    continue
                }
                if (!entry.isFile()) continue
                const rel = toPosixPath(path.relative(root, abs))
                if (isProductionReaderFile(rel)) {
                    found.push(rel)
                }
            }
        }
    }
    return found.sort()
}

interface ParsedProdFile {
    readonly rel: string
    readonly key: string
    readonly cleanSource: string
    readonly directImports: ReadonlyArray<{
        readonly targetKey: string
        readonly namedBindings: readonly string[] | null
        readonly isStarReExport: boolean
        readonly isReExport: boolean
    }>
}

function buildProductionGraph(root: string, aliases: WorkspaceAliases): {
    readonly files: ParsedProdFile[]
    readonly reExportParents: ReadonlyMap<string, ReadonlySet<string>>
} {
    const relPaths = listProductionFiles(root)
    const files: ParsedProdFile[] = []
    const reExportParents = new Map<string, Set<string>>()

    for (const rel of relPaths) {
        const abs = path.join(root, rel)
        let raw: string
        try {
            raw = readFileSync(abs, 'utf8')
        } catch {
            continue
        }
        const key = moduleKey(rel)
        const imports = extractImportSpecifiers(raw)
        const directImports: Array<{
            targetKey: string
            namedBindings: readonly string[] | null
            isStarReExport: boolean
            isReExport: boolean
        }> = []

        for (const item of imports) {
            const resolved = resolveImportSpecifier(rel, item.specifier, aliases)
            if (!resolved) continue
            const targetKey = moduleKey(resolved)
            directImports.push({
                targetKey,
                namedBindings: item.namedBindings,
                isStarReExport: item.isStarReExport,
                isReExport: item.isReExport
            })
            if (item.isReExport && targetKey !== key) {
                const parents = reExportParents.get(targetKey) ?? new Set<string>()
                parents.add(key)
                reExportParents.set(targetKey, parents)
            }
        }

        files.push({
            rel,
            key,
            cleanSource: stripComments(raw),
            directImports
        })
    }

    return { files, reExportParents }
}

function reachableModuleKeys(
    targetKey: string,
    reExportParents: ReadonlyMap<string, ReadonlySet<string>>
): Set<string> {
    const keys = new Set<string>([targetKey])
    const queue = [targetKey]
    while (queue.length > 0) {
        const current = queue.pop()!
        const parents = reExportParents.get(current)
        if (!parents) continue
        for (const parent of parents) {
            if (!keys.has(parent)) {
                keys.add(parent)
                queue.push(parent)
            }
        }
    }
    return keys
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface ChangedFilePair {
    readonly file: string
    readonly baseSource: string | null
    readonly headSource: string
}

export function findUnusedNewExports(
    root: string,
    changedFiles: readonly ChangedFilePair[]
): UnusedExportViolation[] {
    const candidates: Array<{ file: string; exp: NamedExportInfo }> = []

    for (const entry of changedFiles) {
        if (!isUnusedExportTarget(entry.file)) continue
        const headExports = extractNamedExports(entry.file, entry.headSource)
        if (headExports.length === 0) continue
        const baseNames = new Set(
            entry.baseSource === null
                ? []
                : extractNamedExports(entry.file, entry.baseSource).map((item) => item.name)
        )
        for (const exp of headExports) {
            if (baseNames.has(exp.name)) continue
            if (exp.exempt || INTENTIONAL_TEST_EXPORT_RE.test(exp.name)) continue
            candidates.push({ file: entry.file, exp })
        }
    }

    if (candidates.length === 0) {
        return []
    }

    const aliases = loadWorkspaceAliases(root)
    const { files, reExportParents } = buildProductionGraph(root, aliases)
    const violations: UnusedExportViolation[] = []

    for (const { file, exp } of candidates) {
        const exportKey = moduleKey(file)
        const reachable = reachableModuleKeys(exportKey, reExportParents)
        const nameRe = new RegExp(`\\b${escapeRegExp(exp.name)}\\b`)
        let referenced = false

        for (const consumer of files) {
            if (consumer.rel === file) continue
            const isBarrelFile = /\/index\.tsx?$/.test(consumer.rel)
            for (const imp of consumer.directImports) {
                if (!reachable.has(imp.targetKey)) continue
                // Re-export barrels propagate symbols via `reExportParents` without consuming them.
                if (imp.isStarReExport || (imp.isReExport && isBarrelFile)) continue
                if (imp.namedBindings !== null) {
                    if (imp.namedBindings.includes(exp.name)) {
                        referenced = true
                        break
                    }
                    continue
                }
                if (nameRe.test(consumer.cleanSource)) {
                    referenced = true
                    break
                }
            }
            if (referenced) break
        }

        if (!referenced) {
            violations.push({
                file,
                line: exp.line,
                name: exp.name,
                message: `${file}:${exp.line} newly exported \`${exp.name}\` has no non-test production reference in cli/hub/web/shared/relay. Remove \`export\`, wire its caller, or add \`// unused-export-ok: <reason>\`.`
            })
        }
    }

    return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}
