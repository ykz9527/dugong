import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { GardenerCheckSummary } from '@hapi/protocol'
import type { RawGardenerFinding } from './scanner'

/**
 * Deterministic, zero-token test-hygiene scanner for the Weekly Gardener.
 *
 * Works across repositories with graceful skip when no test files exist:
 *  1. `test_hygiene:dead-exports`      — TS/JS production exports referenced only by tests.
 *  2. `test_hygiene:fragmented-suites` — Single modules fragmented across >= 3-4 sibling test files.
 *  3. `test_hygiene:bloated-files`     — Oversized test files that are strong DSL/fixture refactor candidates.
 *  4. `test_hygiene:smell-hotspots`    — High-confidence structural test smells (hardcoded schema versions,
 *                                        Object.keys tautologies, heavy module-mocking, CSS class pinning).
 */

const IGNORE_DIRS = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.vitepress',
    'fixtures',
    'vendor',
    '.next',
    'target',
    '__pycache__',
    '.venv',
    'venv'
])

const MAX_FILES = 15_000
const MAX_FILE_BYTES = 1_500_000
const MAX_SAMPLES = 8
const HYGIENE_FS_CONCURRENCY = 8

const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/[^/]+\.(?:ts|tsx|js|jsx|mjs|cjs)|[^/]+\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/i
const TS_JS_PROD_RE = /\.(?:ts|tsx|js|jsx)$/i
const TEST_HELPER_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|testSupport|mockData|e2e|scripts)\//i
const INTENTIONAL_TEST_EXPORT_RE = /(?:ForTests?|ForTesting)$|^_|^(?:reset|clear|makeTest)/
const EXPORT_DECL_RE = /^export\s+(?:async\s+)?(?:function|const)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/gm
const IDENT_RE = /\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g
const TEST_CASE_RE = /\b(?:it|test)(?:\.(?:each|skip|only|concurrent|skipIf|if))?\s*\(|\bdef\s+test_|\bfunc\s+Test[A-Z]/g
const MODULE_MOCK_RE = /\b(?:vi\.mock|jest\.mock|mock\.module)\s*\(/g
const CSS_PIN_RE = /(?:toHaveClass|className[^;\n]{0,80}(?:toContain|toMatch))\s*\([^)\n]*(?:bg-\[var|text-\[var|hover:|dark:|rounded-(?:sm|md|lg|xl|full)|px-\d|py-\d|pt-\d|pb-\d|pr-\d|pl-\d|gap-\d|top-px|border-current|opacity-\d|badge-success|text-(?:amber|red|green|emerald|slate|zinc|gray)-\d)/g
const OBJECT_KEYS_TAUTOLOGY_RE = /for\s*\(\s*const\s+[A-Za-z_$]\w*\s+of\s+[A-Z0-9_]+\s*\)\s*\{\s*expect\(\s*[A-Z0-9_]+\[[A-Za-z_$]\w*\]\s*\)\.toBeDefined\(\)/
const HARDCODED_SCHEMA_VERSION_RE = /user_version[\s\S]{0,120}\.toBe\(\s*[1-9]\d+\s*\)/

export type TestHygieneCheckResult = {
    summary: GardenerCheckSummary
    findings: RawGardenerFinding[]
}

export type TestHygieneRunner = (workdir: string) => Promise<TestHygieneCheckResult> | TestHygieneCheckResult

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await fsp.access(targetPath)
        return true
    } catch {
        return false
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    if (items.length === 0) return []
    const results = new Array<R>(items.length)
    let nextIndex = 0
    const workerCount = Math.min(Math.max(1, concurrency), items.length)
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const current = nextIndex
                nextIndex += 1
                results[current] = await worker(items[current], current)
            }
        })
    )
    return results
}

/** Replace comments and string literals with spaces while preserving line structure. */
function stripCommentsAndStrings(source: string): string {
    let out = ''
    let i = 0
    const n = source.length
    while (i < n) {
        const ch = source[i]
        const next = source[i + 1]
        if (ch === '/' && next === '/') {
            while (i < n && source[i] !== '\n') { out += ' '; i += 1 }
            continue
        }
        if (ch === '/' && next === '*') {
            out += '  '
            i += 2
            while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
                out += source[i] === '\n' ? '\n' : ' '
                i += 1
            }
            if (i < n) { out += '  '; i += 2 }
            continue
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            const quote = ch
            out += ' '
            i += 1
            while (i < n) {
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

async function walkRepoFiles(root: string): Promise<string[]> {
    const out: string[] = []
    let currentDirs: string[] = [root]
    while (currentDirs.length > 0 && out.length < MAX_FILES) {
        const batch = currentDirs
        currentDirs = []
        const listed = await mapWithConcurrency(batch, HYGIENE_FS_CONCURRENCY, async (dir) => {
            try {
                const entries = await fsp.readdir(dir, { withFileTypes: true })
                return { dir, entries }
            } catch {
                return { dir, entries: [] as Dirent[] }
            }
        })
        for (const { dir, entries } of listed) {
            const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
            for (const entry of sorted) {
                if (entry.isSymbolicLink()) continue
                if (entry.isDirectory()) {
                    if (!IGNORE_DIRS.has(entry.name)) {
                        currentDirs.push(join(dir, entry.name))
                    }
                    continue
                }
                if (!entry.isFile()) continue
                out.push(join(dir, entry.name))
                if (out.length >= MAX_FILES) break
            }
            if (out.length >= MAX_FILES) break
        }
    }
    return out
}

async function readTextSafe(filePath: string): Promise<string | null> {
    try {
        const info = await fsp.stat(filePath)
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return null
        return await fsp.readFile(filePath, 'utf8')
    } catch {
        return null
    }
}

function rootStemForTestFile(relPath: string): string {
    const dir = dirname(relPath)
    let name = basename(relPath)
    name = name.replace(/\.(?:test|spec)\.[^.]+$/i, '')
    name = name.replace(/_test\.(?:py|go)$/i, '')
    name = name.replace(/^test_([^.]+)\.py$/i, '$1')
    const rootStem = name.split('.')[0] || name
    return dir === '.' ? rootStem : `${dir}/${rootStem}`
}

type ExportRecord = {
    file: string
    name: string
    line: number
    prodRefs: number
    selfUses: number
    testFiles: Set<string>
}

type RepoFileEntry = { rel: string; abs: string }

function isExportCandidateProdFile(rel: string): boolean {
    const base = basename(rel)
    if (base === 'index.ts' || base === 'index.tsx' || base === 'index.js' || base === 'index.jsx') return false
    return !TEST_HELPER_PATH_RE.test(rel)
}

async function collectProductionExports(prodTsFiles: readonly RepoFileEntry[]): Promise<{
    exportsByName: Map<string, ExportRecord[]>
    allExports: ExportRecord[]
    prodExportCountByFile: Map<string, number>
    cachedProdTexts: Map<string, string | null>
}> {
    const exportsByName = new Map<string, ExportRecord[]>()
    const allExports: ExportRecord[] = []
    const prodExportCountByFile = new Map<string, number>()
    const cachedProdTexts = new Map<string, string | null>()

    const candidateFiles = prodTsFiles.filter((prod) => isExportCandidateProdFile(prod.rel))
    const rawContents = await mapWithConcurrency(candidateFiles, HYGIENE_FS_CONCURRENCY, (prod) =>
        readTextSafe(prod.abs)
    )

    for (let idx = 0; idx < candidateFiles.length; idx += 1) {
        const prod = candidateFiles[idx]
        const raw = rawContents[idx]
        cachedProdTexts.set(prod.rel, raw)
        if (!raw) continue
        const stripped = stripCommentsAndStrings(raw)

        // Track symmetric decrypt* helpers paired with encrypt* in the same file (e.g. wire-format crypto tests).
        const fileExportNames = new Set<string>()
        const candidates: Array<{ name: string; offset: number }> = []
        EXPORT_DECL_RE.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = EXPORT_DECL_RE.exec(stripped)) !== null) {
            const name = match[1]
            fileExportNames.add(name)
            candidates.push({ name, offset: match.index })
        }
        prodExportCountByFile.set(prod.rel, candidates.length)

        for (const cand of candidates) {
            if (INTENTIONAL_TEST_EXPORT_RE.test(cand.name)) continue
            if (cand.name.startsWith('decrypt') && fileExportNames.has(`encrypt${cand.name.slice('decrypt'.length)}`)) continue

            const line = stripped.slice(0, cand.offset).split('\n').length
            const identRe = new RegExp(`\\b${cand.name}\\b`, 'g')
            const selfMatches = stripped.match(identRe)?.length ?? 0
            const rec: ExportRecord = {
                file: prod.rel,
                name: cand.name,
                line,
                prodRefs: 0,
                selfUses: Math.max(0, selfMatches - 1),
                testFiles: new Set()
            }
            allExports.push(rec)
            const list = exportsByName.get(cand.name)
            if (list) list.push(rec)
            else exportsByName.set(cand.name, [rec])
        }
    }

    return { exportsByName, allExports, prodExportCountByFile, cachedProdTexts }
}

async function countCrossFileProdRefs(
    prodTsFiles: readonly RepoFileEntry[],
    exportsByName: ReadonlyMap<string, ExportRecord[]>,
    cachedProdTexts: Map<string, string | null>
): Promise<void> {
    if (exportsByName.size === 0) return

    const uncachedFiles = prodTsFiles.filter((prod) => !cachedProdTexts.has(prod.rel))
    const extraContents = await mapWithConcurrency(uncachedFiles, HYGIENE_FS_CONCURRENCY, (prod) =>
        readTextSafe(prod.abs)
    )
    for (let idx = 0; idx < uncachedFiles.length; idx += 1) {
        cachedProdTexts.set(uncachedFiles[idx].rel, extraContents[idx])
    }

    for (const prod of prodTsFiles) {
        const raw = cachedProdTexts.get(prod.rel)
        if (!raw) continue
        const seen = new Set<string>()
        IDENT_RE.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = IDENT_RE.exec(raw)) !== null) {
            const word = match[0]
            if (seen.has(word)) continue
            seen.add(word)
            const entries = exportsByName.get(word)
            if (!entries) continue
            for (const entry of entries) {
                if (entry.file !== prod.rel) entry.prodRefs += 1
            }
        }
    }
}

async function analyzeTestFiles(
    testFiles: readonly RepoFileEntry[],
    exportsByName: ReadonlyMap<string, ExportRecord[]>
): Promise<{
    stemGroups: Map<string, Array<{ rel: string; lines: number }>>
    bloatedFiles: Array<{ rel: string; lines: number; testCount: number; avgLines: number }>
    smellHotspots: string[]
}> {
    const stemGroups = new Map<string, Array<{ rel: string; lines: number }>>()
    const bloatedFiles: Array<{ rel: string; lines: number; testCount: number; avgLines: number }> = []
    const smellHotspots: string[] = []

    const testContents = await mapWithConcurrency(testFiles, HYGIENE_FS_CONCURRENCY, (tf) =>
        readTextSafe(tf.abs)
    )

    for (let idx = 0; idx < testFiles.length; idx += 1) {
        const tf = testFiles[idx]
        const raw = testContents[idx]
        if (!raw) continue
        const lines = raw.split('\n').length
        const testCount = (raw.match(TEST_CASE_RE) ?? []).length

        // Fragmentation grouping (skip migration-vN files which are version-indexed)
        if (!/migration-v\d+\.test\./i.test(tf.rel)) {
            const stem = rootStemForTestFile(tf.rel)
            const list = stemGroups.get(stem) ?? []
            list.push({ rel: tf.rel, lines })
            stemGroups.set(stem, list)
        }

        // Bloat / DSL candidate detection
        const avgLines = Math.round(lines / Math.max(1, testCount))
        if (lines >= 2_500 || (lines >= 1_500 && avgLines >= 45)) {
            bloatedFiles.push({ rel: tf.rel, lines, testCount, avgLines })
        }

        // High-confidence smell hotspots
        if (/migration-v\d+\.test\.ts$/i.test(tf.rel) && HARDCODED_SCHEMA_VERSION_RE.test(raw)) {
            smellHotspots.push(`${tf.rel} (hardcoded schema version)`)
        } else if (OBJECT_KEYS_TAUTOLOGY_RE.test(raw)) {
            smellHotspots.push(`${tf.rel} (Object.keys tautology)`)
        } else {
            const moduleMocks = (raw.match(MODULE_MOCK_RE) ?? []).length
            if (moduleMocks >= 10) {
                smellHotspots.push(`${tf.rel} (${moduleMocks} module mocks)`)
            } else if (/\.test\.tsx$/i.test(tf.rel)) {
                const cssPins = (raw.match(CSS_PIN_RE) ?? []).length
                if (cssPins >= 3) {
                    smellHotspots.push(`${tf.rel} (${cssPins} CSS class pins)`)
                }
            }
        }

        // Record test references to exported production symbols
        if (exportsByName.size > 0) {
            const seen = new Set<string>()
            IDENT_RE.lastIndex = 0
            let match: RegExpExecArray | null
            while ((match = IDENT_RE.exec(raw)) !== null) {
                const word = match[0]
                if (seen.has(word)) continue
                seen.add(word)
                const entries = exportsByName.get(word)
                if (!entries) continue
                for (const entry of entries) {
                    entry.testFiles.add(tf.rel)
                }
            }
        }
    }

    return { stemGroups, bloatedFiles, smellHotspots }
}

export async function scanTestHygiene(workdir: string): Promise<TestHygieneCheckResult> {
    const root = resolve(workdir)
    if (!(await pathExists(root))) {
        return {
            summary: { check: 'test_hygiene', status: 'skipped', count: 0, detail: 'Repository directory not found' },
            findings: []
        }
    }

    const absFiles = await walkRepoFiles(root)
    const testFiles: RepoFileEntry[] = []
    const prodTsFiles: RepoFileEntry[] = []

    for (const abs of absFiles) {
        const rel = relative(root, abs).replace(/\\/g, '/')
        if (TEST_FILE_RE.test(rel)) {
            testFiles.push({ rel, abs })
        } else if (TS_JS_PROD_RE.test(rel) && !rel.endsWith('.d.ts')) {
            prodTsFiles.push({ rel, abs })
        }
    }

    if (testFiles.length === 0) {
        return {
            summary: { check: 'test_hygiene', status: 'skipped', count: 0, detail: 'No test files found' },
            findings: []
        }
    }

    // 1. Collect candidate production exports (TS/JS) and count cross-file prod vs test references.
    const { exportsByName, allExports, prodExportCountByFile, cachedProdTexts } = await collectProductionExports(prodTsFiles)
    await countCrossFileProdRefs(prodTsFiles, exportsByName, cachedProdTexts)

    // 2. Scan every test file once for test references, fragmentation, bloat, and structural smell hotspots.
    const { stemGroups, bloatedFiles, smellHotspots } = await analyzeTestFiles(testFiles, exportsByName)

    const findings: RawGardenerFinding[] = []

    // Finding 1: test-only dead production exports
    const deadExports = allExports.filter((e) => e.prodRefs === 0 && e.selfUses === 0 && e.testFiles.size > 0)
    if (deadExports.length > 0) {
        const deadByFile = new Map<string, ExportRecord[]>()
        for (const item of deadExports) {
            const list = deadByFile.get(item.file) ?? []
            list.push(item)
            deadByFile.set(item.file, list)
        }
        // Sort whole-file dead modules first, then by dead export count desc
        const sortedFiles = Array.from(deadByFile.entries()).sort((a, b) => {
            const aWhole = a[1].length >= (prodExportCountByFile.get(a[0]) ?? 1) ? 1 : 0
            const bWhole = b[1].length >= (prodExportCountByFile.get(b[0]) ?? 1) ? 1 : 0
            if (bWhole !== aWhole) return bWhole - aWhole
            return b[1].length - a[1].length || a[0].localeCompare(b[0])
        })
        const samples = sortedFiles.slice(0, MAX_SAMPLES).map(([file, items]) => {
            const names = items.slice(0, 3).map((x) => x.name).join(', ')
            const more = items.length > 3 ? ` +${items.length - 3}` : ''
            const firstTest = Array.from(items[0].testFiles)[0] ?? ''
            return `${file}:${items[0].line} (${names}${more}) <- only in ${firstTest}`
        })
        findings.push({
            key: 'test_hygiene:dead-exports',
            check: 'test_hygiene',
            severity: 'warning',
            title: `${deadExports.length} production export(s) referenced only by tests`,
            detail: `${deadByFile.size} production file(s) export symbols with zero non-test callers. Verify no dynamic/external caller exists, then delete dead code and tests together.`,
            count: deadExports.length,
            samples
        })
    }

    // Finding 2: fragmented sibling test suites
    const fragmented = Array.from(stemGroups.entries())
        .map(([stem, group]) => ({
            stem,
            count: group.length,
            totalLines: group.reduce((sum, g) => sum + g.lines, 0)
        }))
        .filter((g) => g.count >= 4 || (g.count >= 3 && g.totalLines >= 400))
        .sort((a, b) => b.count - a.count || b.totalLines - a.totalLines)
    if (fragmented.length > 0) {
        findings.push({
            key: 'test_hygiene:fragmented-suites',
            check: 'test_hygiene',
            severity: 'info',
            title: `${fragmented.length} module(s) split across 3+ fragmented test files`,
            detail: 'Consolidating single-PR sibling test files cuts per-file runner/jsdom startup cost and duplicated fixture setup.',
            count: fragmented.length,
            samples: fragmented.slice(0, MAX_SAMPLES).map((g) => `${g.stem} (${g.count} files, ${g.totalLines}L)`)
        })
    }

    // Finding 3: oversized DSL-refactor candidates
    if (bloatedFiles.length > 0) {
        bloatedFiles.sort((a, b) => b.lines - a.lines)
        findings.push({
            key: 'test_hygiene:bloated-files',
            check: 'test_hygiene',
            severity: 'info',
            title: `${bloatedFiles.length} oversized test file(s) ready for DSL/fixture consolidation`,
            detail: 'Keep real regression scenarios intact; hoist shared harnesses/builders and collapse same-branch cases with it.each.',
            count: bloatedFiles.length,
            samples: bloatedFiles.slice(0, MAX_SAMPLES).map((f) => `${f.rel} (${f.lines}L, ${f.testCount} tests, ~${f.avgLines}L/test)`)
        })
    }

    // Finding 4: structural smell hotspots
    if (smellHotspots.length > 0) {
        findings.push({
            key: 'test_hygiene:smell-hotspots',
            check: 'test_hygiene',
            severity: 'warning',
            title: `${smellHotspots.length} test file(s) with high-confidence structural smells`,
            detail: 'Files with hardcoded migration schema versions, constant-table tautologies, >= 10 module mocks, or repeated CSS utility pinning.',
            count: smellHotspots.length,
            samples: smellHotspots.slice(0, MAX_SAMPLES)
        })
    }

    const totalCount = findings.reduce((sum, item) => sum + item.count, 0)
    return {
        summary: {
            check: 'test_hygiene',
            status: findings.length > 0 ? 'issues' : 'clean',
            count: totalCount,
            detail: findings.length === 0 ? `Scanned ${testFiles.length} test file(s)` : `${findings.length} category(s) across ${testFiles.length} test files`
        },
        findings
    }
}
