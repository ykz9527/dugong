#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveRepoRoot } from './state'

export const REQUIRED_FEATURE_SECTIONS = [
    '## 子功能',
    '## 怎么到达',
    '## 怎么驱动',
    '## 哪里容易骗人'
] as const

export type ParsedFeatureDoc = {
    file: string
    id: string | null
    routes: string[]
    missingSections: string[]
}

export type FeatureMapIntegrityResult = {
    ok: boolean
    featureCount: number
    journeyCount: number
    routerRoutes: string[]
    coveredRoutes: string[]
    uncoveredRoutes: string[]
    features: ParsedFeatureDoc[]
    errors: string[]
}

export type RouteChangeReminder = {
    shouldRemind: boolean
    changedRouteFiles: string[]
    changedMapFiles: string[]
}

function normalizeRoutePath(raw: string): string {
    const collapsed = raw.replace(/\/+/g, '/')
    if (collapsed.length > 1 && collapsed.endsWith('/')) {
        return collapsed.slice(0, -1)
    }
    return collapsed || '/'
}

/**
 * Extract concrete full route paths from `web/src/router.tsx` `createRoute` declarations.
 */
export function extractRoutesFromRouterSource(source: string): string[] {
    const routePattern = /const\s+(\w+)\s*=\s*createRoute\(\s*\{([\s\S]*?)\}\s*\)/g
    const nodes = new Map<string, { parent: string; path: string }>()

    for (const match of source.matchAll(routePattern)) {
        const varName = match[1]
        const body = match[2]
        const parentMatch = /getParentRoute\s*:\s*\(\s*\)\s*=>\s*(\w+)/.exec(body)
        const pathMatch = /\bpath\s*:\s*['"]([^'"]+)['"]/.exec(body)
        const idMatch = /\bid\s*:\s*['"]([^'"]+)['"]/.exec(body)
        if (!parentMatch || (!pathMatch && !idMatch)) continue
        nodes.set(varName, { parent: parentMatch[1], path: pathMatch ? pathMatch[1] : '' })
    }

    const resolvePath = (varName: string, depth = 0): string | null => {
        if (depth > 16) return null
        if (varName === 'rootRoute') return ''
        const node = nodes.get(varName)
        if (!node) return null
        const parentPath = resolvePath(node.parent, depth + 1)
        if (parentPath === null) return null
        if (node.path === '') {
            return parentPath
        }
        if (node.path === '/') {
            return parentPath || '/'
        }
        const joined = node.path.startsWith('/')
            ? node.path
            : `${parentPath}/${node.path}`
        return normalizeRoutePath(joined)
    }

    const out = new Set<string>()
    for (const [varName, node] of nodes.entries()) {
        if (node.path === '') continue
        const full = resolvePath(varName)
        if (full) out.add(normalizeRoutePath(full))
    }
    return [...out].sort()
}

export function parseFeatureDoc(file: string, content: string): ParsedFeatureDoc {
    let id: string | null = null
    const routes: string[] = []

    const fmMatch = /^---\n([\s\S]*?)\n---/.exec(content)
    if (fmMatch) {
        const lines = fmMatch[1].split('\n')
        let inRoutes = false
        for (const rawLine of lines) {
            const line = rawLine.trimEnd()
            if (/^id:\s*/.test(line)) {
                id = line.replace(/^id:\s*/, '').trim() || null
                inRoutes = false
            } else if (/^routes:\s*$/.test(line)) {
                inRoutes = true
            } else if (inRoutes && /^\s+-\s+/.test(line)) {
                const route = line.replace(/^\s+-\s+/, '').trim()
                if (route) routes.push(normalizeRoutePath(route))
            } else if (/^[a-zA-Z0-9_-]+:/.test(line)) {
                inRoutes = false
            }
        }
    }

    const missingSections = REQUIRED_FEATURE_SECTIONS.filter((heading) => !content.includes(heading))
    return { file, id, routes, missingSections }
}

export function checkFeatureMapIntegrity(repoRoot: string = resolveRepoRoot()): FeatureMapIntegrityResult {
    const errors: string[] = []
    const verifyDocsDir = join(repoRoot, 'docs', 'verify')
    const featuresDir = join(verifyDocsDir, 'references', 'features')
    const skillPath = join(verifyDocsDir, 'SKILL.md')
    const readmePath = join(verifyDocsDir, 'README.md')
    const journeysPath = join(verifyDocsDir, 'references', 'journeys.md')
    const routerPath = join(repoRoot, 'web', 'src', 'router.tsx')

    for (const requiredFile of [skillPath, readmePath, journeysPath, routerPath]) {
        if (!existsSync(requiredFile)) {
            errors.push(`Missing required file: ${requiredFile}`)
        }
    }

    const routerRoutes = existsSync(routerPath)
        ? extractRoutesFromRouterSource(readFileSync(routerPath, 'utf8'))
        : []

    const featureFiles = existsSync(featuresDir)
        ? readdirSync(featuresDir).filter((name) => name.endsWith('.md')).sort()
        : []

    const features: ParsedFeatureDoc[] = []
    const coveredSet = new Set<string>()
    const seenIds = new Set<string>()

    for (const name of featureFiles) {
        const content = readFileSync(join(featuresDir, name), 'utf8')
        const parsed = parseFeatureDoc(name, content)
        features.push(parsed)
        if (!parsed.id) {
            errors.push(`${name}: missing frontmatter id`)
        } else if (seenIds.has(parsed.id)) {
            errors.push(`${name}: duplicate feature id ${parsed.id}`)
        } else {
            seenIds.add(parsed.id)
        }
        if (parsed.routes.length === 0) {
            errors.push(`${name}: missing frontmatter routes`)
        }
        if (parsed.missingSections.length > 0) {
            errors.push(`${name}: missing section(s): ${parsed.missingSections.join(', ')}`)
        }
        for (const route of parsed.routes) {
            coveredSet.add(route)
        }
    }

    const uncoveredRoutes = routerRoutes.filter((route) => !coveredSet.has(route))
    if (uncoveredRoutes.length > 0) {
        errors.push(`Routes in web/src/router.tsx missing from feature map: ${uncoveredRoutes.join(', ')}`)
    }

    const journeyCount = existsSync(journeysPath)
        ? (readFileSync(journeysPath, 'utf8').match(/^##\s+旅程\s+\d+/gm) ?? []).length
        : 0
    if (journeyCount < 5) {
        errors.push(`Expected at least 5 cross-page journeys in docs/verify/references/journeys.md, found ${journeyCount}`)
    }

    return {
        ok: errors.length === 0,
        featureCount: features.length,
        journeyCount,
        routerRoutes,
        coveredRoutes: [...coveredSet].sort(),
        uncoveredRoutes,
        features,
        errors
    }
}

export function isWebRouteFile(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/')
    if (normalized === 'web/src/router.tsx') return true
    if (normalized.startsWith('web/src/routes/') && !/\.test\.[jt]sx?$/.test(normalized)) {
        return true
    }
    return false
}

export function isFeatureMapFile(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/')
    return normalized.startsWith('docs/verify/')
}

export function checkRouteChangeReminder(changedFiles: readonly string[]): RouteChangeReminder {
    const changedRouteFiles = changedFiles.filter(isWebRouteFile)
    const changedMapFiles = changedFiles.filter(isFeatureMapFile)
    return {
        shouldRemind: changedRouteFiles.length > 0 && changedMapFiles.length === 0,
        changedRouteFiles,
        changedMapFiles
    }
}

function readGitDiffFiles(repoRoot: string, baseRef: string): string[] {
    const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
        cwd: repoRoot,
        encoding: 'utf8'
    })
    return out.split('\n').map((line) => line.trim()).filter(Boolean)
}

function main(): void {
    const argv = process.argv.slice(2)
    const repoRoot = resolve(resolveRepoRoot())
    const baseIdx = argv.indexOf('--base')
    const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : undefined
    const remindOnly = argv.includes('--remind-only')

    const integrity = checkFeatureMapIntegrity(repoRoot)
    if (!integrity.ok) {
        for (const err of integrity.errors) {
            if (process.env.GITHUB_ACTIONS === 'true') {
                console.log(`::warning title=Feature map drift::${err}`)
            } else {
                console.error(`[feature-map] ${err}`)
            }
        }
        if (!remindOnly) {
            process.exit(1)
        }
    } else {
        console.log(
            `[feature-map] OK: ${integrity.featureCount} feature files cover all ${integrity.routerRoutes.length} routes; ${integrity.journeyCount} journeys.`
        )
    }

    if (baseRef) {
        const changed = readGitDiffFiles(repoRoot, baseRef)
        const reminder = checkRouteChangeReminder(changed)
        if (reminder.shouldRemind) {
            const msg = `Web routes changed (${reminder.changedRouteFiles.join(', ')}) without updating docs/verify/references/features/. Please verify whether the feature map needs an update.`
            if (process.env.GITHUB_ACTIONS === 'true') {
                console.log(`::warning title=Update verification feature map::${msg}`)
            } else {
                console.warn(`[feature-map] REMINDER: ${msg}`)
            }
        } else if (reminder.changedRouteFiles.length > 0) {
            console.log(`[feature-map] Route changes paired with feature map updates (${reminder.changedMapFiles.length} doc file(s)).`)
        }
    }
}

if (import.meta.main) {
    main()
}
