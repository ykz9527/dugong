import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const WORKSPACE_PACKAGES = ['cli', 'hub', 'web', 'shared', 'relay'] as const
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|json)$/i
const JS_TO_TS_EXT_RE = /\.(?:[cm]?js|jsx)$/i

export interface WorkspaceAliases {
    /** Exact package specifier -> repo-relative target file (e.g. `@hapi/protocol/modes` -> `shared/src/modes.ts`). */
    readonly exactExports: ReadonlyMap<string, string>
    /** Prefix package specifier -> repo-relative base dir (e.g. `@hapi/protocol/` -> `shared/src/`). */
    readonly prefixExports: ReadonlyMap<string, string>
}

export interface ExtractedImport {
    readonly specifier: string
    /** Named bindings when parsed from `import { a, b as c } from '...'`; null for wildcard/default/dynamic/mock. */
    readonly namedBindings: readonly string[] | null
    /** True when the statement is a `export ... from '...'` re-export. */
    readonly isReExport: boolean
    /** True when it is `export * from '...'`. */
    readonly isStarReExport: boolean
}

export function toPosixPath(filePath: string): string {
    return filePath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function moduleKey(repoRelPath: string): string {
    const normalized = toPosixPath(repoRelPath)
    const withoutExt = SCRIPT_EXT_RE.test(normalized)
        ? normalized.replace(SCRIPT_EXT_RE, '')
        : normalized
    return withoutExt.replace(/\/index$/, '')
}

/**
 * Strip JS/TS comments while preserving string literals and newline counts.
 */
export function stripComments(source: string): string {
    let out = ''
    let i = 0
    const len = source.length
    while (i < len) {
        const ch = source[i]
        const next = source[i + 1]
        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') {
                out += ' '
                i += 1
            }
            continue
        }
        if (ch === '/' && next === '*') {
            out += '  '
            i += 2
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
                out += source[i] === '\n' ? '\n' : ' '
                i += 1
            }
            if (i < len) {
                out += '  '
                i += 2
            }
            continue
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            const quote = ch
            out += ch
            i += 1
            while (i < len) {
                const cur = source[i]
                if (cur === '\\') {
                    out += source.slice(i, i + 2)
                    i += 2
                    continue
                }
                out += cur
                i += 1
                if (cur === quote) break
                if (quote !== '`' && cur === '\n') break
            }
            continue
        }
        out += ch
        i += 1
    }
    return out
}

/**
 * Strip comments and string literals while keeping newlines intact.
 */
export function stripCommentsAndStrings(source: string): string {
    let out = ''
    let i = 0
    const len = source.length
    while (i < len) {
        const ch = source[i]
        const next = source[i + 1]
        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') {
                out += ' '
                i += 1
            }
            continue
        }
        if (ch === '/' && next === '*') {
            out += '  '
            i += 2
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
                out += source[i] === '\n' ? '\n' : ' '
                i += 1
            }
            if (i < len) {
                out += '  '
                i += 2
            }
            continue
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            const quote = ch
            out += ' '
            i += 1
            while (i < len) {
                if (source[i] === '\\') {
                    out += '  '
                    i += 2
                    continue
                }
                if (source[i] === quote) {
                    out += ' '
                    i += 1
                    break
                }
                if (quote !== '`' && source[i] === '\n') {
                    out += '\n'
                    i += 1
                    break
                }
                out += source[i] === '\n' ? '\n' : ' '
                i += 1
            }
            continue
        }
        out += ch
        i += 1
    }
    return out
}

function readPackageExports(root: string, pkgDir: string): {
    name: string
    exports: Record<string, unknown>
} | null {
    const manifestPath = path.join(root, pkgDir, 'package.json')
    if (!existsSync(manifestPath)) return null
    try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
            name?: unknown
            exports?: unknown
        }
        if (typeof parsed.name !== 'string') return null
        const exportsObj =
            parsed.exports && typeof parsed.exports === 'object' && !Array.isArray(parsed.exports)
                ? (parsed.exports as Record<string, unknown>)
                : {}
        return { name: parsed.name, exports: exportsObj }
    } catch {
        return null
    }
}

function extractExportTarget(entry: unknown): string | null {
    if (typeof entry === 'string') return entry
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>
        if (typeof record.default === 'string') return record.default
        if (typeof record.import === 'string') return record.import
        if (typeof record.types === 'string') return record.types
    }
    return null
}

export function loadWorkspaceAliases(root: string): WorkspaceAliases {
    const exactExports = new Map<string, string>()
    const prefixExports = new Map<string, string>()

    for (const pkgDir of ['shared', 'hub', 'cli', 'web', 'relay']) {
        const pkg = readPackageExports(root, pkgDir)
        if (!pkg) continue
        prefixExports.set(`${pkg.name}/`, `${pkgDir}/src/`)
        for (const [subpath, rawTarget] of Object.entries(pkg.exports)) {
            const target = extractExportTarget(rawTarget)
            if (!target) continue
            const resolvedTarget = toPosixPath(path.posix.join(pkgDir, target))
            const specifier = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, '')}`
            exactExports.set(specifier, resolvedTarget)
        }
    }

    if (!exactExports.has('@hapi/protocol')) {
        exactExports.set('@hapi/protocol', 'shared/src/index.ts')
    }
    if (!prefixExports.has('@hapi/protocol/')) {
        prefixExports.set('@hapi/protocol/', 'shared/src/')
    }

    return { exactExports, prefixExports }
}

function importerPackage(importerRelPath: string): string | null {
    const normalized = toPosixPath(importerRelPath)
    const slash = normalized.indexOf('/')
    if (slash === -1) return null
    const top = normalized.slice(0, slash)
    return (WORKSPACE_PACKAGES as readonly string[]).includes(top) ? top : null
}

/**
 * Resolve a module import specifier from `importerRelPath` to a repo-relative path
 * (possibly without extension). Returns `null` for external npm packages and `node:*` builtins.
 */
export function resolveImportSpecifier(
    importerRelPath: string,
    specifier: string,
    aliases: WorkspaceAliases
): string | null {
    if (!specifier || specifier.startsWith('node:')) {
        return null
    }
    const cleanSpec = specifier.split(/[?#]/, 1)[0]
    if (!cleanSpec) return null

    if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../') || cleanSpec === '.' || cleanSpec === '..') {
        const dir = path.posix.dirname(toPosixPath(importerRelPath))
        const joined = toPosixPath(path.posix.normalize(path.posix.join(dir, cleanSpec)))
        if (joined.startsWith('../')) return null
        return JS_TO_TS_EXT_RE.test(joined) ? joined.replace(JS_TO_TS_EXT_RE, '') : joined
    }

    if (cleanSpec.startsWith('@/')) {
        const pkg = importerPackage(importerRelPath)
        if (!pkg) return null
        const rest = cleanSpec.slice(2)
        const joined = toPosixPath(path.posix.normalize(path.posix.join(pkg, 'src', rest)))
        return JS_TO_TS_EXT_RE.test(joined) ? joined.replace(JS_TO_TS_EXT_RE, '') : joined
    }

    const exact = aliases.exactExports.get(cleanSpec)
    if (exact) {
        return exact
    }

    for (const [prefix, baseDir] of aliases.prefixExports) {
        if (cleanSpec.startsWith(prefix)) {
            const rest = cleanSpec.slice(prefix.length)
            const joined = toPosixPath(path.posix.normalize(path.posix.join(baseDir, rest)))
            return JS_TO_TS_EXT_RE.test(joined) ? joined.replace(JS_TO_TS_EXT_RE, '') : joined
        }
    }

    return null
}

function parseNamedList(clause: string): string[] | null {
    const braceStart = clause.indexOf('{')
    const braceEnd = clause.lastIndexOf('}')
    if (braceStart === -1 || braceEnd === -1 || braceEnd <= braceStart) {
        return null
    }
    // If there is also a default or namespace binding alongside `{ ... }`, keep conservative null.
    const before = clause.slice(0, braceStart).replace(/\btype\b/g, '').replace(/,/g, '').trim()
    if (before.length > 0) {
        return null
    }
    const inner = clause.slice(braceStart + 1, braceEnd)
    const names: string[] = []
    for (const rawPart of inner.split(',')) {
        const cleaned = rawPart.replace(/^\s*type\s+/, '').trim()
        if (!cleaned) continue
        const exported = cleaned.split(/\s+as\s+/)[0]?.trim()
        if (exported) names.push(exported)
    }
    return names
}

const STATIC_IMPORT_RE =
    /(?:^|[;\n])\s*(import|export)\s+(type\s+)?(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};=]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^};=]*\}))?)\s+from\s*['"]([^'"\n]+)['"]/g
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n])\s*import\s*['"]([^'"\n]+)['"]/g
const CALL_SPECIFIER_RE =
    /\b(?:import|require|(?:vi|jest)\.(?:mock|doMock|importActual|importOriginal)|mock\.module)(?:\s*<[^>()]*>)?\s*\(\s*['"]([^'"\n]+)['"]/g

export function extractImportSpecifiers(source: string): ExtractedImport[] {
    const clean = stripComments(source)
    const results: ExtractedImport[] = []

    STATIC_IMPORT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = STATIC_IMPORT_RE.exec(clean)) !== null) {
        const kind = match[1]
        const typePrefix = match[2] ?? ''
        const clause = `${typePrefix}${match[3]}`.trim()
        const specifier = match[4]
        const isReExport = kind === 'export'
        const isStarReExport = isReExport && /^(?:type\s+)?\*/.test(clause)
        const namedBindings = isStarReExport ? null : parseNamedList(clause)
        results.push({ specifier, namedBindings, isReExport, isStarReExport })
    }

    SIDE_EFFECT_IMPORT_RE.lastIndex = 0
    while ((match = SIDE_EFFECT_IMPORT_RE.exec(clean)) !== null) {
        results.push({
            specifier: match[1],
            namedBindings: null,
            isReExport: false,
            isStarReExport: false
        })
    }

    CALL_SPECIFIER_RE.lastIndex = 0
    while ((match = CALL_SPECIFIER_RE.exec(clean)) !== null) {
        results.push({
            specifier: match[1],
            namedBindings: null,
            isReExport: false,
            isStarReExport: false
        })
    }

    return results
}

const EXPORT_NAME_DECL_RE =
    /(?:^|\n)\s*export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|enum|type|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
const EXPORT_LIST_RE = /(?:^|\n)\s*export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/g

export function extractTopLevelExportNames(source: string): Set<string> {
    const clean = stripComments(source)
    const names = new Set<string>()
    let match: RegExpExecArray | null

    EXPORT_NAME_DECL_RE.lastIndex = 0
    while ((match = EXPORT_NAME_DECL_RE.exec(clean)) !== null) {
        names.add(match[1])
    }

    EXPORT_LIST_RE.lastIndex = 0
    while ((match = EXPORT_LIST_RE.exec(clean)) !== null) {
        for (const raw of match[1].split(',')) {
            const cleaned = raw.replace(/^\s*type\s+/, '').trim()
            if (!cleaned) continue
            const parts = cleaned.split(/\s+as\s+/)
            const exported = (parts[1] ?? parts[0]).trim()
            if (exported && exported !== 'default') {
                names.add(exported)
            }
        }
    }

    return names
}
