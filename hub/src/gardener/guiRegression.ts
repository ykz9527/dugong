import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import {
    normalizeWorkspacePath,
    type GardenerCheckSummary,
    type GardenerFindingScreenshot
} from '@hapi/protocol'
import type { StoredTask } from '../store'
import {
    resolveRepoFromWorkdir,
    type NormalizedDiscoveredRepo
} from '../sync/workspaceRepoDiscovery'
import type { RawGardenerFinding } from './scanner'

/**
 * Low-coupling GUI regression adapter for external Playwright regression suites
 * (such as sibling `cokep-qa` workspaces).
 *
 * Security & isolation invariants:
 * - Never writes into or modifies the external QA suite directory.
 * - Strips live hub environment variables before spawning regression subprocesses.
 * - Forces an isolated `QA_REPORT_ROOT` under `<dataDir>/gardener-gui-reports/<configId>/<timestamp>`.
 * - Refuses live hub ports (`3006`, `3008`).
 * - Serializes concurrent runs targeting the same `<target>` with an in-process mutex.
 */

export const GARDENER_GUI_REPORTS_DIRNAME = 'gardener-gui-reports'
export const FORBIDDEN_QA_PORTS = new Set([3006, 3008])
export const DEFAULT_GUI_QA_TIMEOUT_MS = 15 * 60 * 1000
const MIN_GUI_QA_TIMEOUT_MS = 1_000
const MAX_OUTPUT_TAIL_CHARS = 8_192
const MAX_FINDING_KEY_LEN = 160
const MAX_ERROR_DETAIL_LEN = 320
const GUI_FS_CONCURRENCY = 8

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

export const ALLOWED_SCREENSHOT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])

const STRIPPED_ENV_KEYS = new Set([
    'DUGONG_HOME',
    'DUGONG_LISTEN_PORT',
    'DUGONG_LISTEN_HOST',
    'DUGONG_API_URL',
    'DUGONG_PUBLIC_URL',
    'DUGONG_DRY_RUN',
    'DUGONG_OFFICIAL_WEB_URL',
    'DUGONG_RELAY_API',
    'DUGONG_RELAY_AUTH',
    'DUGONG_RELAY_FORCE_TCP',
    'DUGONG_BUG_INTAKE_TOKEN',
    'DUGONG_BUG_ADMINS',
    'DUGONG_BUGFIX_DISABLED',
    'CLI_API_TOKEN',
    'DB_PATH',
    'PORT',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_NOTIFICATION',
    'SERVERCHAN_SENDKEY',
    'SERVERCHAN_NOTIFICATION',
    'SERVERCHAN_BACKGROUND_ONLY',
    'VAPID_SUBJECT',
    'FCM_SERVICE_ACCOUNT_PATH',
    'APNS_KEY_P8_PATH',
    'APNS_KEY_ID',
    'APNS_TEAM_ID',
    'APNS_BUNDLE_ID',
    'APNS_ENV',
    'CORS_ORIGINS',
    'COKEP_KNOWLEDGE_DB'
])

const STRIPPED_ENV_PREFIXES = [
    'DUGONG_PILOT_',
    'DUGONG_TASK_',
    'DUGONG_SESSION_',
    'DUGONG_WORKTREE_',
    'DUGONG_RUNNER_',
    'DUGONG_CLI_',
    'DUGONG_HUB_',
    'DUGONG_DEPLOY_',
    'DUGONG_BUG_',
    'DUGONG_BUGFIX_',
    'DUGONG_GUI_QA_',
    'HAPI_'
] as const

export type GuiQaTargetInfo = {
    id: string
    name: string
    repoSlug: string | null
    repoName: string | null
    maintainer: string | null
    targetDir: string
    configPath: string
}

export type GuiRegressionExecutionRequest = {
    qaDir: string
    target: GuiQaTargetInfo
    reportRoot: string
    env: Record<string, string>
    timeoutMs: number
}

export type GuiRegressionExecutionResult = {
    exitCode: number | null
    timedOut: boolean
    stdout: string
    stderr: string
    resultsJsonPath: string
}

export type GuiRegressionRunner = (
    request: GuiRegressionExecutionRequest
) => Promise<GuiRegressionExecutionResult>

export type GuiRegressionCheckMeta = {
    targetId: string
    targetName: string
    repoSlug: string | null
    maintainer: string | null
    qaDir: string
    reportRoot: string
    reproCommand: string
}

export type GuiRegressionCheckOutcome = {
    summary: GardenerCheckSummary
    findings: RawGardenerFinding[]
    meta: GuiRegressionCheckMeta | null
}

export type GuiRegressionCheckInput = {
    configId: string
    workdir: string
    dataDir: string
    userPaths?: readonly string[]
    tasks?: ReadonlyArray<Pick<StoredTask, 'workdir' | 'pullRequest' | 'updatedAt'>>
    now?: number
    dryRunMode?: boolean
    qaDir?: string | null
    env?: NodeJS.ProcessEnv
    runner?: GuiRegressionRunner
    sshConfigText?: string | null
}

export type GuiRegressionCheckRunner = (input: GuiRegressionCheckInput) => Promise<GuiRegressionCheckOutcome>

type PlaywrightAttachment = {
    name?: string
    contentType?: string
    path?: string
}

type PlaywrightError = {
    message?: string
    stack?: string
    location?: {
        file?: string
        line?: number
        column?: number
    }
}

type PlaywrightTestResult = {
    retry?: number
    status?: string
    error?: PlaywrightError
    errors?: PlaywrightError[]
    attachments?: PlaywrightAttachment[]
}

type PlaywrightTest = {
    projectName?: string
    expectedStatus?: string
    status?: string
    results?: PlaywrightTestResult[]
}

type PlaywrightSpec = {
    title?: string
    ok?: boolean
    file?: string
    line?: number
    column?: number
    tests?: PlaywrightTest[]
}

type PlaywrightSuite = {
    title?: string
    file?: string
    specs?: PlaywrightSpec[]
    suites?: PlaywrightSuite[]
}

type PlaywrightJsonReport = {
    suites?: PlaywrightSuite[]
    errors?: PlaywrightError[]
}

const targetLocks = new Map<string, Promise<void>>()

/** Serialize concurrent operations targeting the same `<qaDir>::<target>` key. */
export async function withGuiQaTargetLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = targetLocks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolvePromise) => {
        release = resolvePromise
    })
    const chained = previous.then(() => current)
    targetLocks.set(lockKey, chained)

    await previous
    try {
        return await fn()
    } finally {
        release()
        if (targetLocks.get(lockKey) === chained) {
            targetLocks.delete(lockKey)
        }
    }
}

export function stripAnsi(text: string): string {
    return text
        // eslint-disable-next-line no-control-regex
        .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function sanitizePathSegment(raw: string): string {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
    return cleaned || 'default'
}

function shellQuote(arg: string): string {
    if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg
    return `'${arg.replace(/'/g, `'\\''`)}'`
}

export function buildGuiRegressionReproCommand(qaDir: string, reportRoot: string, targetId: string): string {
    return `cd ${shellQuote(qaDir)} && QA_REPORT_ROOT=${shellQuote(reportRoot)} npm run regression -- ${shellQuote(targetId)}`
}

export function isGuiQaDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.DUGONG_GUI_QA_ENABLED?.trim().toLowerCase()
    return raw === '0' || raw === 'false' || raw === 'off'
}

export function resolveGuiQaTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.DUGONG_GUI_QA_TIMEOUT_MS?.trim()
    if (!raw) return DEFAULT_GUI_QA_TIMEOUT_MS
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed < MIN_GUI_QA_TIMEOUT_MS) {
        return DEFAULT_GUI_QA_TIMEOUT_MS
    }
    return parsed
}

export async function isValidQaSuiteDir(dir: string): Promise<boolean> {
    try {
        const abs = resolve(dir)
        const [runnerStat, targetsStat] = await Promise.all([
            fsp.stat(join(abs, 'tests', 'run.mjs')),
            fsp.stat(join(abs, 'targets'))
        ])
        return runnerStat.isFile() && targetsStat.isDirectory()
    } catch {
        return false
    }
}

export async function resolveGuiQaDir(
    workdir: string,
    env: NodeJS.ProcessEnv = process.env,
    explicitQaDir?: string | null
): Promise<string | null> {
    if (explicitQaDir !== undefined) {
        if (!explicitQaDir || !explicitQaDir.trim()) return null
        const resolved = resolve(explicitQaDir.trim())
        return (await isValidQaSuiteDir(resolved)) ? resolved : null
    }

    const fromEnv = env.DUGONG_GUI_QA_DIR?.trim()
    if (fromEnv) {
        const resolved = resolve(fromEnv)
        return (await isValidQaSuiteDir(resolved)) ? resolved : null
    }

    const normalizedWorkdir = resolve(workdir)
    const sibling = join(dirname(normalizedWorkdir), 'cokep-qa')
    return (await isValidQaSuiteDir(sibling)) ? sibling : null
}

function cleanMaintainerValue(raw: string | null | undefined): string | null {
    if (!raw) return null
    const stripped = raw
        .replace(/[（(][\s\S]*?[）)]/g, '')
        .replace(/[`*_]/g, '')
        .trim()
    if (!stripped) return null
    if (/^(?:待定|tbd|none|n\/a|-+)$/i.test(stripped)) return null
    return stripped
}

function extractPrimaryRepoSlug(cell: string): string | null {
    const primarySegment = cell.split(/[（(]/)[0] ?? cell
    const fromSegment = matchRepoSlugInText(primarySegment)
    if (fromSegment) return fromSegment
    return matchRepoSlugInText(cell)
}

function matchRepoSlugInText(text: string): string | null {
    const backtickMatch = /`([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)`/.exec(text)
    if (backtickMatch?.[1]) {
        return backtickMatch[1].replace(/\.git$/i, '')
    }
    const plainMatch = /\b([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\b/.exec(text)
    if (plainMatch?.[1]) {
        return plainMatch[1].replace(/\.git$/i, '')
    }
    return null
}

export function parseTargetMarkdown(
    markdown: string,
    fallbackId: string
): {
    name: string
    repoSlug: string | null
    repoName: string | null
    maintainer: string | null
} {
    let name = fallbackId
    let fmMaintainer: string | null = null

    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
    if (frontmatter?.[1]) {
        for (const rawLine of frontmatter[1].split(/\r?\n/)) {
            const nameMatch = /^名称\s*:\s*(.+)$/.exec(rawLine.trim())
            if (nameMatch?.[1]?.trim()) {
                name = nameMatch[1].trim()
            }
            const maintainerMatch = /^维护人\s*:\s*(.*)$/.exec(rawLine.trim())
            if (maintainerMatch) {
                fmMaintainer = cleanMaintainerValue(maintainerMatch[1])
            }
        }
    }

    let repoSlug: string | null = null
    let tableMaintainer: string | null = null

    for (const rawLine of markdown.split(/\r?\n/)) {
        const repoRow = /^\|\s*被测仓库\s*\|\s*(.+?)\s*\|$/.exec(rawLine.trim())
        if (repoRow?.[1] && !repoSlug) {
            repoSlug = extractPrimaryRepoSlug(repoRow[1])
        }
        const maintainerRow = /^\|\s*维护人\s*\|\s*(.+?)\s*\|$/.exec(rawLine.trim())
        if (maintainerRow?.[1] && !tableMaintainer) {
            tableMaintainer = cleanMaintainerValue(maintainerRow[1])
        }
    }

    const repoName = repoSlug ? (repoSlug.split('/').pop() ?? null) : null
    return {
        name,
        repoSlug,
        repoName,
        maintainer: fmMaintainer ?? tableMaintainer
    }
}

export async function discoverGuiQaTargets(qaDir: string): Promise<GuiQaTargetInfo[]> {
    const targetsRoot = join(resolve(qaDir), 'targets')
    let entries: Dirent[]
    try {
        entries = await fsp.readdir(targetsRoot, { withFileTypes: true })
    } catch {
        return []
    }

    const candidates = entries
        .filter((entry) => entry.name && !entry.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name))

    const resolved = await mapWithConcurrency(candidates, GUI_FS_CONCURRENCY, async (entry) => {
        const targetDir = join(targetsRoot, entry.name)
        const configPath = join(targetDir, 'tests', 'target.config.ts')
        try {
            if (!entry.isDirectory() && !(await fsp.stat(targetDir)).isDirectory()) return null
            if (!(await fsp.stat(configPath)).isFile()) return null
        } catch {
            return null
        }

        const targetMdPath = join(targetDir, 'target.md')
        let parsed = {
            name: entry.name,
            repoSlug: null as string | null,
            repoName: null as string | null,
            maintainer: null as string | null
        }
        try {
            parsed = parseTargetMarkdown(await fsp.readFile(targetMdPath, 'utf8'), entry.name)
        } catch {
            // Keep defaults when target.md does not exist or cannot be read.
        }

        return {
            id: entry.name,
            name: parsed.name,
            repoSlug: parsed.repoSlug,
            repoName: parsed.repoName,
            maintainer: parsed.maintainer,
            targetDir,
            configPath
        }
    })

    return resolved.filter((item): item is GuiQaTargetInfo => item !== null)
}

export function parseTargetMapEnv(raw: string | undefined): Map<string, string> {
    const map = new Map<string, string>()
    const trimmed = raw?.trim()
    if (!trimmed) return map

    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [key, value] of Object.entries(parsed)) {
                    const normKey = key.trim().toLowerCase()
                    if (normKey && typeof value === 'string') {
                        map.set(normKey, value.trim())
                    }
                }
                return map
            }
        } catch {
            // Fall through to key=value parsing
        }
    }

    for (const chunk of trimmed.split(/[,;\n]+/)) {
        const item = chunk.trim()
        if (!item) continue
        const eqIdx = item.indexOf('=')
        if (eqIdx <= 0) continue
        const key = item.slice(0, eqIdx).trim().toLowerCase()
        const value = item.slice(eqIdx + 1).trim()
        if (key) {
            map.set(key, value)
        }
    }

    return map
}

export function matchGuiQaTarget(input: {
    workdir: string
    targets: readonly GuiQaTargetInfo[]
    resolvedRepo?: NormalizedDiscoveredRepo | null
    targetMapRaw?: string
}): GuiQaTargetInfo | null {
    if (input.targets.length === 0) return null

    const normalizedWorkdir = normalizeWorkspacePath(input.workdir)
    const dirName = basename(normalizedWorkdir).toLowerCase()
    const displaySlug = input.resolvedRepo?.displaySlug.toLowerCase() ?? null
    const repoName = input.resolvedRepo?.repo.toLowerCase() ?? null

    const targetMap = parseTargetMapEnv(input.targetMapRaw)
    if (targetMap.size > 0) {
        const lookupKeys = [
            normalizedWorkdir.toLowerCase(),
            displaySlug,
            repoName,
            dirName
        ].filter((k): k is string => Boolean(k))

        for (const key of lookupKeys) {
            if (!targetMap.has(key)) continue
            const mapped = targetMap.get(key) ?? ''
            if (!mapped || /^(?:none|skip|off)$/i.test(mapped)) {
                return null
            }
            const found = input.targets.find((t) => t.id.toLowerCase() === mapped.toLowerCase())
            return found ?? null
        }
    }

    if (displaySlug) {
        const bySlug = input.targets.find((t) => t.repoSlug?.toLowerCase() === displaySlug)
        if (bySlug) return bySlug
    }

    if (repoName) {
        const byRepo = input.targets.find(
            (t) => t.repoName?.toLowerCase() === repoName || t.id.toLowerCase() === repoName
        )
        if (byRepo) return byRepo
    }

    if (dirName) {
        const byDir = input.targets.find(
            (t) => t.repoName?.toLowerCase() === dirName || t.id.toLowerCase() === dirName
        )
        if (byDir) return byDir
    }

    return null
}

export function assertSafeQaPort(rawPort: string | number | undefined | null): void {
    if (rawPort === undefined || rawPort === null) return
    const text = String(rawPort).trim()
    if (!text) return
    const port = Number.parseInt(text, 10)
    if (FORBIDDEN_QA_PORTS.has(port)) {
        throw new Error(`Refusing to run GUI regression on live hub port ${port}`)
    }
}

export function sanitizeGuiRegressionEnv(
    baseEnv: NodeJS.ProcessEnv,
    options: {
        reportRoot: string
        qaDir?: string
        qaPort?: string | number | null
    }
): Record<string, string> {
    const resolvedReportRoot = resolve(options.reportRoot)
    if (!options.reportRoot.trim()) {
        throw new Error('QA_REPORT_ROOT is required for isolated GUI regression runs')
    }
    if (options.qaDir) {
        const resolvedQaDir = resolve(options.qaDir)
        const qaPrefix = resolvedQaDir.endsWith(sep) ? resolvedQaDir : `${resolvedQaDir}${sep}`
        if (resolvedReportRoot === resolvedQaDir || resolvedReportRoot.startsWith(qaPrefix)) {
            throw new Error(`Refusing to write GUI regression reports inside QA suite directory: ${resolvedReportRoot}`)
        }
    }

    assertSafeQaPort(options.qaPort ?? baseEnv.QA_PORT)

    const clean: Record<string, string> = {}
    for (const [key, value] of Object.entries(baseEnv)) {
        if (typeof value !== 'string') continue
        if (STRIPPED_ENV_KEYS.has(key)) continue
        if (STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
        clean[key] = value
    }

    clean.QA_REPORT_ROOT = resolvedReportRoot
    if (options.qaPort !== undefined && options.qaPort !== null && String(options.qaPort).trim() !== '') {
        clean.QA_PORT = String(options.qaPort).trim()
    }

    return clean
}

async function resolvePathStrictlyInsideRealRoot(candidatePath: string, realRoot: string): Promise<string | null> {
    try {
        const realCandidate = await fsp.realpath(candidatePath)
        const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
        if (!realCandidate.startsWith(prefix)) {
            return null
        }
        return realCandidate
    } catch {
        return null
    }
}

export async function isPathStrictlyInsideDir(candidatePath: string, allowedRootDir: string): Promise<string | null> {
    try {
        const realRoot = await fsp.realpath(allowedRootDir)
        return await resolvePathStrictlyInsideRealRoot(candidatePath, realRoot)
    } catch {
        return null
    }
}

export function buildGuiRegressionFindingKey(targetId: string, specFile: string, caseTitle: string): string {
    const cleanTarget = targetId.trim().replace(/[^A-Za-z0-9._-]+/g, '_') || 'target'
    const cleanSpec = specFile
        .trim()
        .replace(/^\.\/+/, '')
        .replace(/\s+/g, '_')
        .replace(/[^A-Za-z0-9._/-]+/g, '_') || 'unknown.spec.ts'
    const cleanCase = caseTitle
        .trim()
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/:/g, '_') || 'unnamed'

    const full = `gui_regression:${cleanTarget}:${cleanSpec}:${cleanCase}`
    if (full.length <= MAX_FINDING_KEY_LEN) return full

    const hash = createHash('sha256').update(full).digest('hex').slice(0, 8)
    const budget = MAX_FINDING_KEY_LEN - hash.length - 1
    return `${full.slice(0, budget)}~${hash}`
}

function summarizePlaywrightError(raw: string): string {
    const cleaned = stripAnsi(raw).replace(/\r\n/g, '\n').trim()
    if (!cleaned) return 'GUI regression test failed'

    const callLogIdx = cleaned.indexOf('\nCall log:')
    const primary = (callLogIdx >= 0 ? cleaned.slice(0, callLogIdx) : cleaned)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 4)
        .join(' | ')

    if (primary.length <= MAX_ERROR_DETAIL_LEN) return primary
    return `${primary.slice(0, MAX_ERROR_DETAIL_LEN - 1)}…`
}

function firstErrorLine(raw: string): string | null {
    const cleaned = stripAnsi(raw).replace(/\r\n/g, '\n').trim()
    if (!cleaned) return null
    const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean)
    const expectedOrReceived = lines.find((line) => /^(?:Expected|Received|Timeout)/i.test(line))
    const picked = expectedOrReceived ?? lines[0]
    if (!picked) return null
    return picked.length <= 160 ? picked : `${picked.slice(0, 159)}…`
}

function isImageAttachment(attachment: PlaywrightAttachment): boolean {
    if (attachment.contentType && /^image\/(?:png|jpeg|webp)$/i.test(attachment.contentType.trim())) {
        return true
    }
    if (attachment.path) {
        return ALLOWED_SCREENSHOT_EXTENSIONS.has(extname(attachment.path).toLowerCase())
    }
    return false
}

async function extractSafeScreenshots(
    results: readonly PlaywrightTestResult[],
    realReportRoot: string | null
): Promise<GardenerFindingScreenshot[]> {
    if (!realReportRoot) return []
    const screenshots: GardenerFindingScreenshot[] = []
    const seen = new Set<string>()

    // Prefer screenshots from the latest failed attempt, falling back to earlier failed attempts.
    const ordered = [...results].reverse()
    for (const result of ordered) {
        for (const attachment of result.attachments ?? []) {
            if (!attachment || typeof attachment.path !== 'string' || !attachment.path.trim()) continue
            if (!isImageAttachment(attachment)) continue
            const safeRealPath = await resolvePathStrictlyInsideRealRoot(attachment.path, realReportRoot)
            if (!safeRealPath || seen.has(safeRealPath)) continue
            try {
                if (!(await fsp.stat(safeRealPath)).isFile()) continue
            } catch {
                continue
            }
            seen.add(safeRealPath)
            screenshots.push({
                label: attachment.name?.trim() || basename(safeRealPath),
                path: safeRealPath
            })
        }
        if (screenshots.length > 0) break
    }

    return screenshots
}

function resolveEffectiveTestStatus(test: PlaywrightTest): 'expected' | 'unexpected' | 'flaky' | 'skipped' {
    if (
        test.status === 'expected'
        || test.status === 'unexpected'
        || test.status === 'flaky'
        || test.status === 'skipped'
    ) {
        return test.status
    }
    const results = test.results ?? []
    if (results.length === 0) return 'skipped'
    const last = results[results.length - 1]
    const lastStatus = last?.status
    if (lastStatus === 'skipped') return 'skipped'
    if (lastStatus === 'passed') {
        const hadFailure = results.slice(0, -1).some((r) => r.status && r.status !== 'passed' && r.status !== 'skipped')
        return hadFailure ? 'flaky' : 'expected'
    }
    return 'unexpected'
}

export type ParsedPlaywrightResults = {
    findings: RawGardenerFinding[]
    passedCount: number
    failedCount: number
    flakyCount: number
    skippedCount: number
    topLevelErrors: string[]
}

type PendingFailedCase = {
    key: string
    title: string
    detail: string
    samples: string[]
    screenshotResults: readonly PlaywrightTestResult[]
}

export async function parsePlaywrightResultsJson(
    raw: unknown,
    options: {
        targetId: string
        qaDir: string
        reportRoot: string
    }
): Promise<ParsedPlaywrightResults> {
    const report = (raw && typeof raw === 'object' ? raw : {}) as PlaywrightJsonReport
    const topLevelErrors: string[] = []
    for (const err of report.errors ?? []) {
        const msg = err?.message ?? err?.stack
        if (typeof msg === 'string' && msg.trim()) {
            topLevelErrors.push(summarizePlaywrightError(msg))
        }
    }

    let passedCount = 0
    let failedCount = 0
    let flakyCount = 0
    let skippedCount = 0

    const pendingCases: PendingFailedCase[] = []
    const reproCommand = buildGuiRegressionReproCommand(options.qaDir, options.reportRoot, options.targetId)

    const walkSuites = (
        suites: readonly PlaywrightSuite[] | undefined,
        inheritedFile: string,
        describeTitles: readonly string[]
    ) => {
        for (const suite of suites ?? []) {
            if (!suite || typeof suite !== 'object') continue
            const suiteFile = suite.file?.trim() || inheritedFile
            const title = suite.title?.trim() || ''
            const isFileHeader = !title || title === suiteFile || title === basename(suiteFile)
            const nextDescribes = isFileHeader ? describeTitles : [...describeTitles, title]

            for (const spec of suite.specs ?? []) {
                if (!spec || typeof spec !== 'object') continue
                const specFile = spec.file?.trim() || suiteFile || 'unknown.spec.ts'
                const specTitle = spec.title?.trim() || 'unnamed test'
                const baseCaseTitle = [...nextDescribes, specTitle].join(' › ')

                for (const test of spec.tests ?? []) {
                    if (!test || typeof test !== 'object') continue
                    const effectiveStatus = resolveEffectiveTestStatus(test)
                    if (effectiveStatus === 'expected') {
                        passedCount += 1
                        continue
                    }
                    if (effectiveStatus === 'flaky') {
                        flakyCount += 1
                        continue
                    }
                    if (effectiveStatus === 'skipped') {
                        skippedCount += 1
                        continue
                    }

                    failedCount += 1
                    const results = test.results ?? []
                    const failedResults = results.filter(
                        (r) => r.status === 'failed' || r.status === 'timedOut' || r.status === 'interrupted'
                    )
                    const chosenResult = failedResults[failedResults.length - 1] ?? results[results.length - 1]
                    const primaryError = chosenResult?.error ?? chosenResult?.errors?.[0]
                    const rawErrorText = primaryError?.message
                        ?? primaryError?.stack
                        ?? (chosenResult?.status === 'timedOut' ? 'Test timed out' : 'Test failed')

                    const detail = summarizePlaywrightError(rawErrorText)
                    const caseTitle = test.projectName?.trim()
                        ? `${baseCaseTitle} [${test.projectName.trim()}]`
                        : baseCaseTitle
                    const key = buildGuiRegressionFindingKey(options.targetId, specFile, caseTitle)

                    const errLoc = primaryError?.location
                    const locFile = errLoc?.file ? basename(errLoc.file) : specFile
                    const locLine = errLoc?.line ?? spec.line
                    const locationSample = locLine && locLine > 0 ? `${locFile}:${locLine}` : locFile
                    const snippet = firstErrorLine(rawErrorText)

                    const samples: string[] = [locationSample]
                    if (snippet && snippet !== locationSample) {
                        samples.push(snippet)
                    }
                    samples.push(`repro: ${reproCommand}`)

                    pendingCases.push({
                        key,
                        title: `${specFile}: ${caseTitle}`,
                        detail,
                        samples,
                        screenshotResults: failedResults.length > 0 ? failedResults : results
                    })
                }
            }

            walkSuites(suite.suites, suiteFile, nextDescribes)
        }
    }

    walkSuites(report.suites, '', [])

    const realReportRoot = pendingCases.length > 0
        ? await fsp.realpath(options.reportRoot).catch(() => null)
        : null
    const resolvedScreenshots = await mapWithConcurrency(
        pendingCases,
        GUI_FS_CONCURRENCY,
        (entry) => extractSafeScreenshots(entry.screenshotResults, realReportRoot)
    )

    const byKey = new Map<string, RawGardenerFinding>()
    for (let idx = 0; idx < pendingCases.length; idx += 1) {
        const entry = pendingCases[idx]
        const screenshots = resolvedScreenshots[idx]
        const existing = byKey.get(entry.key)
        if (existing) {
            existing.count += 1
            const existingPaths = new Set((existing.screenshots ?? []).map((s) => s.path))
            const mergedShots = [...(existing.screenshots ?? [])]
            for (const shot of screenshots) {
                if (!existingPaths.has(shot.path)) {
                    existingPaths.add(shot.path)
                    mergedShots.push(shot)
                }
            }
            existing.screenshots = mergedShots
        } else {
            byKey.set(entry.key, {
                key: entry.key,
                check: 'gui_regression',
                severity: 'error',
                title: entry.title,
                detail: entry.detail,
                count: 1,
                samples: entry.samples,
                screenshots
            })
        }
    }

    return {
        findings: Array.from(byKey.values()),
        passedCount,
        failedCount,
        flakyCount,
        skippedCount,
        topLevelErrors
    }
}

async function readStreamTail(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
    if (!stream) return ''
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let tail = ''
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
                tail += decoder.decode(value, { stream: true })
                if (tail.length > MAX_OUTPUT_TAIL_CHARS * 2) {
                    tail = tail.slice(-MAX_OUTPUT_TAIL_CHARS)
                }
            }
        }
        tail += decoder.decode()
    } finally {
        reader.releaseLock()
    }
    return tail.length > MAX_OUTPUT_TAIL_CHARS ? tail.slice(-MAX_OUTPUT_TAIL_CHARS) : tail
}

export async function defaultGuiRegressionRunner(
    request: GuiRegressionExecutionRequest
): Promise<GuiRegressionExecutionResult> {
    assertSafeQaPort(request.env.QA_PORT)
    await fsp.mkdir(request.reportRoot, { recursive: true })

    let proc: ReturnType<typeof Bun.spawn>
    try {
        proc = Bun.spawn({
            cmd: ['npm', 'run', 'regression', '--', request.target.id],
            cwd: request.qaDir,
            env: request.env,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe'
        })
    } catch (error) {
        return {
            exitCode: null,
            timedOut: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            resultsJsonPath: join(request.reportRoot, request.target.id, 'results.json')
        }
    }

    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const timer = setTimeout(() => {
        timedOut = true
        try { proc.kill('SIGTERM') } catch { /* exited */ }
        killTimer = setTimeout(() => {
            try { proc.kill('SIGKILL') } catch { /* exited */ }
        }, 3_000)
        killTimer.unref?.()
    }, request.timeoutMs)
    timer.unref?.()

    try {
        const [stdout, stderr, exitCode] = await Promise.all([
            readStreamTail(proc.stdout as ReadableStream<Uint8Array>),
            readStreamTail(proc.stderr as ReadableStream<Uint8Array>),
            proc.exited
        ])
        return {
            exitCode,
            timedOut,
            stdout,
            stderr,
            resultsJsonPath: join(request.reportRoot, request.target.id, 'results.json')
        }
    } finally {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
    }
}

function summarizeProcessFailure(exec: GuiRegressionExecutionResult, fallback: string): string {
    if (exec.timedOut) {
        return 'GUI regression timed out'
    }
    const raw = stripAnsi(exec.stderr || exec.stdout).trim()
    if (raw) {
        const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        const tail = lines.slice(-3).join(' | ')
        if (tail) {
            return tail.length <= MAX_ERROR_DETAIL_LEN ? tail : `${tail.slice(0, MAX_ERROR_DETAIL_LEN - 1)}…`
        }
    }
    if (exec.exitCode !== null) {
        return `${fallback} (exit code ${exec.exitCode})`
    }
    return fallback
}

async function readResultsJsonIfPresent(
    resultsJsonPath: string
): Promise<{ present: false } | { present: true; text: string } | { present: true; error: string }> {
    try {
        return { present: true, text: await fsp.readFile(resultsJsonPath, 'utf8') }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { present: false }
        }
        return { present: true, error: error instanceof Error ? error.message : String(error) }
    }
}

export async function runGuiRegressionCheck(input: GuiRegressionCheckInput): Promise<GuiRegressionCheckOutcome> {
    const env = input.env ?? process.env
    if (input.dryRunMode) {
        return {
            summary: { check: 'gui_regression', status: 'skipped', count: 0, detail: 'Skipped in dry-run mode' },
            findings: [],
            meta: null
        }
    }

    if (isGuiQaDisabled(env)) {
        return {
            summary: { check: 'gui_regression', status: 'skipped', count: 0, detail: 'GUI regression disabled' },
            findings: [],
            meta: null
        }
    }

    const qaDir = await resolveGuiQaDir(input.workdir, env, input.qaDir)
    if (!qaDir) {
        return {
            summary: { check: 'gui_regression', status: 'skipped', count: 0, detail: 'No GUI regression suite found' },
            findings: [],
            meta: null
        }
    }

    const targets = await discoverGuiQaTargets(qaDir)
    if (targets.length === 0) {
        return {
            summary: { check: 'gui_regression', status: 'skipped', count: 0, detail: 'No GUI regression targets configured' },
            findings: [],
            meta: null
        }
    }

    const userPaths = input.userPaths && input.userPaths.length > 0 ? input.userPaths : [input.workdir]
    const resolvedRepo = await resolveRepoFromWorkdir({
        workdir: input.workdir,
        userPaths,
        tasks: input.tasks,
        sshConfigText: input.sshConfigText
    })

    const target = matchGuiQaTarget({
        workdir: input.workdir,
        targets,
        resolvedRepo,
        targetMapRaw: env.DUGONG_GUI_QA_TARGET_MAP
    })
    if (!target) {
        return {
            summary: { check: 'gui_regression', status: 'skipped', count: 0, detail: 'No matching GUI regression target' },
            findings: [],
            meta: null
        }
    }

    const now = input.now ?? Date.now()
    const reportRoot = join(
        resolve(input.dataDir),
        GARDENER_GUI_REPORTS_DIRNAME,
        sanitizePathSegment(input.configId),
        String(now)
    )

    let sanitizedEnv: Record<string, string>
    try {
        sanitizedEnv = sanitizeGuiRegressionEnv(env, { reportRoot, qaDir })
    } catch (error) {
        return {
            summary: {
                check: 'gui_regression',
                status: 'error',
                count: 0,
                detail: error instanceof Error ? error.message : String(error)
            },
            findings: [],
            meta: null
        }
    }

    const meta: GuiRegressionCheckMeta = {
        targetId: target.id,
        targetName: target.name,
        repoSlug: target.repoSlug ?? resolvedRepo?.displaySlug ?? null,
        maintainer: target.maintainer,
        qaDir,
        reportRoot,
        reproCommand: buildGuiRegressionReproCommand(qaDir, reportRoot, target.id)
    }

    const timeoutMs = resolveGuiQaTimeoutMs(env)
    const runner = input.runner ?? defaultGuiRegressionRunner
    const lockKey = `${qaDir}::${target.id}`

    const execResult = await withGuiQaTargetLock(lockKey, async () => {
        return await runner({
            qaDir,
            target,
            reportRoot,
            env: sanitizedEnv,
            timeoutMs
        })
    })

    const resultsRead = await readResultsJsonIfPresent(execResult.resultsJsonPath)
    if (resultsRead.present) {
        try {
            if ('error' in resultsRead) {
                throw new Error(resultsRead.error)
            }
            const rawJson = JSON.parse(resultsRead.text) as unknown
            const parsed = await parsePlaywrightResultsJson(rawJson, {
                targetId: target.id,
                qaDir,
                reportRoot
            })

            if (parsed.findings.length > 0) {
                return {
                    summary: {
                        check: 'gui_regression',
                        status: 'issues',
                        count: parsed.findings.length,
                        detail: `${target.id}: ${parsed.failedCount} failed, ${parsed.passedCount} passed`
                    },
                    findings: parsed.findings,
                    meta
                }
            }

            if (execResult.exitCode === 0 && !execResult.timedOut && parsed.topLevelErrors.length === 0) {
                return {
                    summary: {
                        check: 'gui_regression',
                        status: 'clean',
                        count: 0,
                        detail: `${target.id}: ${parsed.passedCount} passed`
                    },
                    findings: [],
                    meta
                }
            }

            const errDetail = parsed.topLevelErrors[0]
                ?? summarizeProcessFailure(execResult, `GUI regression failed for ${target.id}`)
            return {
                summary: {
                    check: 'gui_regression',
                    status: 'error',
                    count: 0,
                    detail: errDetail
                },
                findings: [],
                meta
            }
        } catch (error) {
            return {
                summary: {
                    check: 'gui_regression',
                    status: 'error',
                    count: 0,
                    detail: `Invalid Playwright results.json: ${error instanceof Error ? error.message : String(error)}`
                },
                findings: [],
                meta
            }
        }
    }

    return {
        summary: {
            check: 'gui_regression',
            status: 'error',
            count: 0,
            detail: summarizeProcessFailure(execResult, `GUI regression produced no results.json for ${target.id}`)
        },
        findings: [],
        meta
    }
}
