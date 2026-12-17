import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ResolvedBrowser = {
    path: string | null
    source: 'env' | 'playwright-default' | 'playwright-cache' | 'system' | null
    expectedDefault: string | null
    reason?: string
}

function parseRevision(dirName: string, prefix: string): number {
    if (!dirName.startsWith(prefix)) return -1
    const raw = dirName.slice(prefix.length)
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) ? parsed : -1
}

function scanPlaywrightCacheDir(cacheDir: string): string | null {
    if (!existsSync(cacheDir)) return null

    let entries: string[]
    try {
        entries = readdirSync(cacheDir)
    } catch {
        return null
    }

    const chromiumCandidates = entries
        .map((name) => ({ name, rev: parseRevision(name, 'chromium-') }))
        .filter((item) => item.rev >= 0)
        .sort((a, b) => b.rev - a.rev)

    const relativeFullPaths = [
        join('chrome-linux64', 'chrome'),
        join('chrome-linux', 'chrome'),
        join('chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join('chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    ]

    for (const candidate of chromiumCandidates) {
        for (const rel of relativeFullPaths) {
            const full = join(cacheDir, candidate.name, rel)
            if (existsSync(full)) return full
        }
    }

    const headlessCandidates = entries
        .map((name) => ({ name, rev: parseRevision(name, 'chromium_headless_shell-') }))
        .filter((item) => item.rev >= 0)
        .sort((a, b) => b.rev - a.rev)

    const relativeHeadlessPaths = [
        join('chrome-headless-shell-linux64', 'chrome-headless-shell'),
        join('chrome-linux', 'headless_shell'),
        join('chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        join('chrome-headless-shell-mac-x64', 'chrome-headless-shell')
    ]

    for (const candidate of headlessCandidates) {
        for (const rel of relativeHeadlessPaths) {
            const full = join(cacheDir, candidate.name, rel)
            if (existsSync(full)) return full
        }
    }

    return null
}

const SYSTEM_CHROME_CANDIDATES = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
]

/**
 * Resolve an existing local Chromium executable without ever downloading binaries.
 */
export async function resolveBrowserExecutable(options?: {
    env?: NodeJS.ProcessEnv
    userHome?: string
    playwrightDefaultPath?: string | null
}): Promise<ResolvedBrowser> {
    const env = options?.env ?? process.env
    const userHome = options?.userHome ?? homedir()

    const envPath = env.PLAYWRIGHT_CHROME_PATH?.trim()
    if (envPath) {
        if (existsSync(envPath)) {
            return { path: envPath, source: 'env', expectedDefault: null }
        }
        return {
            path: null,
            source: null,
            expectedDefault: null,
            reason: `PLAYWRIGHT_CHROME_PATH does not exist: ${envPath}`
        }
    }

    let expectedDefault: string | null = options?.playwrightDefaultPath ?? null
    if (expectedDefault === null && options?.playwrightDefaultPath === undefined) {
        try {
            const { chromium } = await import('playwright')
            expectedDefault = chromium.executablePath()
        } catch {
            expectedDefault = null
        }
    }

    if (expectedDefault && existsSync(expectedDefault)) {
        return {
            path: expectedDefault,
            source: 'playwright-default',
            expectedDefault
        }
    }

    const cacheDirs = [
        env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
        join(userHome, '.cache', 'ms-playwright'),
        join(userHome, 'Library', 'Caches', 'ms-playwright')
    ].filter((dir): dir is string => Boolean(dir))

    for (const dir of cacheDirs) {
        const cached = scanPlaywrightCacheDir(dir)
        if (cached) {
            return {
                path: cached,
                source: 'playwright-cache',
                expectedDefault
            }
        }
    }

    for (const sysPath of SYSTEM_CHROME_CANDIDATES) {
        if (existsSync(sysPath)) {
            return {
                path: sysPath,
                source: 'system',
                expectedDefault
            }
        }
    }

    return {
        path: null,
        source: null,
        expectedDefault,
        reason: expectedDefault
            ? `No Chromium binary found (Playwright expected ${expectedDefault}); set PLAYWRIGHT_CHROME_PATH`
            : 'No Chromium binary found; set PLAYWRIGHT_CHROME_PATH'
    }
}
