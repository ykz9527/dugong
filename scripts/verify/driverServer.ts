#!/usr/bin/env bun
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request } from 'playwright'
import { z } from 'zod'
import { isActionableNetworkFailure, isForbiddenTargetUrl, redactSecrets, redactUrlToken } from './isolation'
import { appendJsonl, evidencePaths } from './state'
import type {
    AssertionCheck,
    AssertionRecord,
    ConsoleLogEntry,
    NetworkLogEntry,
    ScreenshotRecord,
    StepRecord
} from './types'

const DriverConfigSchema = z.object({
    port: z.number().int().positive(),
    secret: z.string().min(12),
    webUrl: z.string().url(),
    hubUrl: z.string().url(),
    token: z.string().min(1),
    evidenceDir: z.string().min(1),
    browserPath: z.string().min(1),
    viewport: z.object({
        width: z.number().int().positive(),
        height: z.number().int().positive()
    }),
    allowServiceWorkers: z.boolean().optional()
})

type DriverConfig = z.infer<typeof DriverConfigSchema>

const MAX_IN_MEMORY_LOGS = 5_000

function sanitizeScreenshotName(raw: string): string {
    const base = basename(raw).replace(/\.png$/i, '')
    const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    return cleaned || `shot-${Date.now()}`
}

function parseConfigFromArgs(argv: string[]): DriverConfig {
    const idx = argv.indexOf('--config')
    if (idx < 0 || !argv[idx + 1]) {
        throw new Error('driverServer requires --config <path>')
    }
    const text = readFileSync(argv[idx + 1], 'utf8')
    return DriverConfigSchema.parse(JSON.parse(text))
}

function resolveLocator(
    page: Page,
    input: { selector?: string; text?: string; role?: string; name?: string; index?: number }
): { locator: Locator; label: string } {
    let base: Locator
    let label: string
    if (input.role) {
        base = page.getByRole(
            input.role as Parameters<Page['getByRole']>[0],
            input.name ? { name: input.name } : undefined
        )
        label = input.name ? `role=${input.role}[name=${JSON.stringify(input.name)}]` : `role=${input.role}`
    } else if (input.text) {
        base = page.getByText(input.text, { exact: false })
        label = `text=${JSON.stringify(input.text)}`
    } else if (input.selector) {
        base = page.locator(input.selector)
        label = input.selector
    } else {
        throw new Error('Must specify selector, text, or role')
    }

    const index = input.index ?? 0
    return {
        locator: index === 0 ? base.first() : base.nth(index),
        label: index === 0 ? label : `${label}[${index}]`
    }
}

async function runServer(): Promise<void> {
    const config = parseConfigFromArgs(process.argv.slice(2))
    const paths = evidencePaths(config.evidenceDir)
    mkdirSync(config.evidenceDir, { recursive: true })
    mkdirSync(paths.screenshotsDir, { recursive: true })

    const secrets = [config.token, config.secret]
    const redact = (value: string): string => redactSecrets(value, secrets)

    const browser: Browser = await chromium.launch({
        headless: true,
        executablePath: config.browserPath,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    })

    const context: BrowserContext = await browser.newContext({
        viewport: config.viewport,
        serviceWorkers: config.allowServiceWorkers === false ? 'block' : 'allow'
    })

    // Authenticate against the isolated hub via the same localStorage key the web app reads.
    const webOrigin = new URL(config.webUrl).origin
    await context.addInitScript(
        ({ origin, token }: { origin: string; token: string }) => {
            try {
                localStorage.setItem(`hapi_access_token::${origin}`, token)
            } catch {
                // Ignore storage errors on non-http origins like about:blank
            }
        },
        { origin: webOrigin, token: config.token }
    )

    const page: Page = await context.newPage()
    let workspaceUserInitSeq = 0
    let parking = false
    let onTransientGotoInterruption: (() => void) | null = null

    const networkLog: NetworkLogEntry[] = []
    const consoleLog: ConsoleLogEntry[] = []
    const requestStartedAt = new WeakMap<Request, number>()

    const pushNetwork = (entry: NetworkLogEntry): void => {
        networkLog.push(entry)
        if (networkLog.length > MAX_IN_MEMORY_LOGS) networkLog.shift()
        appendJsonl(paths.network, entry)
    }

    const pushConsole = (entry: ConsoleLogEntry): void => {
        consoleLog.push(entry)
        if (consoleLog.length > MAX_IN_MEMORY_LOGS) consoleLog.shift()
        appendJsonl(paths.console, entry)
    }

    const rewriteJsonl = (filePath: string, entries: readonly unknown[]): void => {
        const content = entries.length > 0
            ? `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
            : ''
        writeFileSync(filePath, content, 'utf8')
    }

    const recordStep = (step: StepRecord): void => {
        appendJsonl(paths.steps, step)
    }

    page.on('request', (request) => {
        requestStartedAt.set(request, Date.now())
    })

    page.on('response', (response) => {
        const request = response.request()
        const started = requestStartedAt.get(request)
        if (response.status() === 504 && /\/\.vite\/deps\//.test(response.url())) {
            onTransientGotoInterruption?.()
        }
        pushNetwork({
            at: new Date().toISOString(),
            method: request.method(),
            url: redact(response.url()),
            resourceType: request.resourceType(),
            status: response.status(),
            ok: response.ok(),
            durationMs: started ? Math.max(0, Date.now() - started) : null,
            failure: null
        })
    })

    page.on('requestfailed', (request) => {
        const failureText = request.failure()?.errorText ?? 'requestfailed'
        if (parking && /ERR_ABORTED/i.test(failureText)) {
            return
        }
        if (
            /ERR_NETWORK_CHANGED/i.test(failureText)
            && (request.url() === webOrigin || request.url().startsWith(`${webOrigin}/`))
            && (request.resourceType() === 'document' || request.resourceType() === 'script')
        ) {
            onTransientGotoInterruption?.()
        }
        const started = requestStartedAt.get(request)
        pushNetwork({
            at: new Date().toISOString(),
            method: request.method(),
            url: redact(request.url()),
            resourceType: request.resourceType(),
            status: null,
            ok: false,
            durationMs: started ? Math.max(0, Date.now() - started) : null,
            failure: failureText
        })
    })

    page.on('console', (msg) => {
        const loc = msg.location()
        const location = loc?.url
            ? `${redact(loc.url)}:${loc.lineNumber ?? 0}:${loc.columnNumber ?? 0}`
            : null
        pushConsole({
            at: new Date().toISOString(),
            kind: 'console',
            level: msg.type(),
            text: redact(msg.text()),
            location
        })
    })

    page.on('pageerror', (error) => {
        pushConsole({
            at: new Date().toISOString(),
            kind: 'pageerror',
            level: 'error',
            text: redact(error.stack || error.message || String(error)),
            location: null
        })
    })

    let shuttingDown = false
    let browserClosed = false
    let server: ReturnType<typeof Bun.serve> | null = null

    const closeBrowserQuietly = async (): Promise<void> => {
        if (browserClosed) return
        browserClosed = true
        try {
            await context.close()
        } catch {
            // Ignore
        }
        try {
            await browser.close()
        } catch {
            // Ignore
        }
    }

    const shutdown = async (exitCode = 0): Promise<void> => {
        if (shuttingDown) return
        shuttingDown = true
        try {
            server?.stop(true)
        } catch {
            // Ignore
        }
        await closeBrowserQuietly()
        process.exit(exitCode)
    }

    process.on('SIGTERM', () => void shutdown(0))
    process.on('SIGINT', () => void shutdown(0))

    // Serialize page operations so concurrent CLI calls cannot interleave actions.
    let queue: Promise<void> = Promise.resolve()
    const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = queue.then(fn, fn)
        queue = run.then(() => undefined, () => undefined)
        return run
    }

    const currentUrl = (): string => redactUrlToken(page.url())

    server = Bun.serve({
        hostname: '127.0.0.1',
        port: config.port,
        async fetch(req) {
            const url = new URL(req.url)
            const secretHeader = req.headers.get('x-verify-secret')
            if (secretHeader !== config.secret) {
                return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
            }

            if (req.method === 'GET' && url.pathname === '/health') {
                const failedNetwork = networkLog.filter(isActionableNetworkFailure).length
                const errorStatuses = networkLog.filter((e) => e.status !== null && e.status >= 400).length
                const consoleErrors = consoleLog.filter((e) => e.kind === 'console' && e.level === 'error').length
                const pageErrors = consoleLog.filter((e) => e.kind === 'pageerror').length
                return Response.json({
                    ok: browser.isConnected(),
                    pid: process.pid,
                    browserConnected: browser.isConnected(),
                    url: currentUrl(),
                    title: await page.title().catch(() => ''),
                    counts: {
                        network: networkLog.length,
                        networkFailed: failedNetwork,
                        networkErrorStatus: errorStatuses,
                        console: consoleLog.length,
                        consoleErrors,
                        pageErrors
                    }
                })
            }

            if (req.method === 'POST' && url.pathname === '/park') {
                return await serialized(async () => {
                    parking = true
                    try {
                        await page.goto('about:blank', { waitUntil: 'load', timeout: 5_000 })
                    } finally {
                        parking = false
                    }
                    return Response.json({ ok: true, url: currentUrl() })
                })
            }

            if (req.method === 'POST' && url.pathname === '/shutdown') {
                await closeBrowserQuietly()
                setTimeout(() => void shutdown(0), 20)
                return Response.json({ ok: true })
            }

            if (req.method === 'GET' && url.pathname === '/network-log') {
                const failedOnly = url.searchParams.get('failed') === '1'
                const statusMinRaw = url.searchParams.get('statusMin')
                const statusMin = statusMinRaw ? Number(statusMinRaw) : null
                const match = url.searchParams.get('match')?.trim() || null
                const limitRaw = url.searchParams.get('limit')
                const limit = limitRaw ? Math.max(1, Number(limitRaw)) : 200

                let entries = [...networkLog]
                if (failedOnly) {
                    entries = entries.filter((e) => isActionableNetworkFailure(e) || (e.status !== null && e.status >= 400))
                }
                if (statusMin !== null && Number.isFinite(statusMin)) {
                    entries = entries.filter((e) => e.status !== null && e.status >= statusMin)
                }
                if (match) {
                    entries = entries.filter((e) => e.url.includes(match))
                }
                return Response.json({
                    ok: true,
                    total: networkLog.length,
                    matched: entries.length,
                    entries: entries.slice(-limit)
                })
            }

            if (req.method === 'POST' && url.pathname === '/network-log/clear') {
                networkLog.length = 0
                writeFileSync(paths.network, '', 'utf8')
                return Response.json({ ok: true })
            }

            if (req.method === 'GET' && url.pathname === '/console-log') {
                const errorsOnly = url.searchParams.get('errors') === '1'
                const limitRaw = url.searchParams.get('limit')
                const limit = limitRaw ? Math.max(1, Number(limitRaw)) : 200
                let entries = [...consoleLog]
                if (errorsOnly) {
                    entries = entries.filter((e) => e.kind === 'pageerror' || e.level === 'error')
                }
                return Response.json({
                    ok: true,
                    total: consoleLog.length,
                    matched: entries.length,
                    entries: entries.slice(-limit)
                })
            }

            if (req.method === 'POST' && url.pathname === '/console-log/clear') {
                consoleLog.length = 0
                writeFileSync(paths.console, '', 'utf8')
                return Response.json({ ok: true })
            }

            const body = req.method === 'POST'
                ? await req.json().catch(() => ({})) as Record<string, unknown>
                : {}

            try {
                if (req.method === 'POST' && url.pathname === '/goto') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const targetRaw = String(body.target ?? '/')
                        const allowExternal = body.allowExternal === true
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 20_000
                        const waitUntil = (typeof body.waitUntil === 'string' ? body.waitUntil : 'domcontentloaded') as 'load' | 'domcontentloaded' | 'networkidle' | 'commit'

                        const resolvedUrl = /^https?:\/\//i.test(targetRaw)
                            ? targetRaw
                            : new URL(targetRaw.startsWith('/') ? targetRaw : `/${targetRaw}`, config.webUrl).toString()

                        if (!allowExternal) {
                            const guard = isForbiddenTargetUrl(resolvedUrl, config.webUrl)
                            if (guard.forbidden) {
                                return Response.json({ ok: false, error: guard.reason }, { status: 400 })
                            }
                        }

                        if (body.clearLogs === true) {
                            networkLog.length = 0
                            consoleLog.length = 0
                            writeFileSync(paths.network, '', 'utf8')
                            writeFileSync(paths.console, '', 'utf8')
                        }

                        if (body.workspaceUserId !== undefined) {
                            const uid = body.workspaceUserId === null ? null : String(body.workspaceUserId)
                            workspaceUserInitSeq += 1
                            const seq = workspaceUserInitSeq
                            if (page.url() === 'about:blank') {
                                // Apply once before the initial page scripts mount, avoiding a double navigation.
                                await page.addInitScript(
                                    ({ nextId, seqNum }: { nextId: string | null; seqNum: number }) => {
                                        try {
                                            const key = '__dugong_verify_ws_seq'
                                            const seen = Number(sessionStorage.getItem(key) ?? '0')
                                            if (seen >= seqNum) return
                                            sessionStorage.setItem(key, String(seqNum))
                                            if (nextId === null) {
                                                localStorage.removeItem('hapi.workspaceUser.v1.activeId')
                                            } else {
                                                localStorage.setItem('hapi.workspaceUser.v1.activeId', nextId)
                                            }
                                        } catch {
                                            // Ignore storage errors
                                        }
                                    },
                                    { nextId: uid, seqNum: seq }
                                )
                            } else {
                                await page.evaluate((nextId: string | null) => {
                                    if (nextId === null) {
                                        localStorage.removeItem('hapi.workspaceUser.v1.activeId')
                                    } else {
                                        localStorage.setItem('hapi.workspaceUser.v1.activeId', nextId)
                                    }
                                }, uid)
                            }
                        }

                        let response: Awaited<ReturnType<Page['goto']>> = null
                        for (let attempt = 0; attempt < 3; attempt += 1) {
                            const netMark = networkLog.length
                            const conMark = consoleLog.length
                            let transientInterrupted = false
                            let graceTimer: ReturnType<typeof setTimeout> | null = null
                            let abortWait: ((error: Error) => void) | null = null
                            const interruptionPromise = new Promise<never>((_resolve, reject) => {
                                abortWait = reject
                            })
                            interruptionPromise.catch(() => {})
                            onTransientGotoInterruption = attempt < 2
                                ? () => {
                                    transientInterrupted = true
                                    if (graceTimer) return
                                    graceTimer = setTimeout(() => {
                                        abortWait?.(new Error('Transient navigation interruption (ERR_NETWORK_CHANGED or Vite 504)'))
                                    }, 1_200)
                                }
                                : null
                            try {
                                response = await page.goto(resolvedUrl, { waitUntil, timeout: timeoutMs })
                                const waitForReady = async () => {
                                    if (typeof body.waitText === 'string' && body.waitText.length > 0) {
                                        await page.getByText(body.waitText, { exact: false }).first().waitFor({ timeout: timeoutMs })
                                    }
                                    if (typeof body.waitSelector === 'string' && body.waitSelector.length > 0) {
                                        await page.locator(body.waitSelector).first().waitFor({ timeout: timeoutMs })
                                    }
                                }
                                const waitPromise = waitForReady()
                                waitPromise.catch(() => {})
                                await Promise.race([waitPromise, interruptionPromise])
                                break
                            } catch (error) {
                                const message = error instanceof Error ? error.message : String(error)
                                const shouldRetry = attempt < 2 && (transientInterrupted || /ERR_NETWORK_CHANGED/i.test(message))
                                if (!shouldRetry) throw error
                                networkLog.splice(netMark)
                                consoleLog.splice(conMark)
                                rewriteJsonl(paths.network, networkLog)
                                rewriteJsonl(paths.console, consoleLog)
                                await new Promise((r) => setTimeout(r, 150))
                            } finally {
                                if (graceTimer) clearTimeout(graceTimer)
                                onTransientGotoInterruption = null
                            }
                        }

                        const result = {
                            ok: true,
                            url: currentUrl(),
                            status: response?.status() ?? null,
                            title: await page.title()
                        }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'goto',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url,
                            details: { target: redact(targetRaw), status: result.status }
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/click') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000
                        const { locator, label } = resolveLocator(page, {
                            selector: typeof body.selector === 'string' ? body.selector : undefined,
                            text: typeof body.text === 'string' ? body.text : undefined,
                            role: typeof body.role === 'string' ? body.role : undefined,
                            name: typeof body.name === 'string' ? body.name : undefined,
                            index: typeof body.index === 'number' ? body.index : 0
                        })
                        await locator.click({ timeout: timeoutMs })
                        const result = { ok: true, target: label, url: currentUrl(), title: await page.title() }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'click',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url,
                            details: { target: label }
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/fill') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000
                        const value = String(body.value ?? '')
                        const { locator, label } = resolveLocator(page, {
                            selector: typeof body.selector === 'string' ? body.selector : undefined,
                            text: typeof body.text === 'string' ? body.text : undefined,
                            role: typeof body.role === 'string' ? body.role : undefined,
                            name: typeof body.name === 'string' ? body.name : undefined,
                            index: typeof body.index === 'number' ? body.index : 0
                        })
                        await locator.fill(value, { timeout: timeoutMs })
                        const result = { ok: true, target: label, url: currentUrl() }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'fill',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url,
                            details: { target: label, valueLength: value.length }
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/press') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const key = String(body.key ?? '')
                        if (!key) throw new Error('press requires key')
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000
                        if (typeof body.selector === 'string' && body.selector) {
                            await page.locator(body.selector).first().press(key, { timeout: timeoutMs })
                        } else {
                            await page.keyboard.press(key)
                        }
                        const result = { ok: true, key, url: currentUrl() }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'press',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url,
                            details: { key, selector: body.selector ?? null }
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/wait') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000
                        if (typeof body.ms === 'number' && body.ms > 0) {
                            await page.waitForTimeout(body.ms)
                        }
                        if (typeof body.text === 'string' && body.text) {
                            await page.getByText(body.text, { exact: false }).first().waitFor({ timeout: timeoutMs })
                        }
                        if (typeof body.selector === 'string' && body.selector) {
                            await page.locator(body.selector).first().waitFor({ timeout: timeoutMs })
                        }
                        if (typeof body.urlContains === 'string' && body.urlContains) {
                            const needle = body.urlContains
                            await page.waitForURL((u) => u.toString().includes(needle), { timeout: timeoutMs })
                        }
                        const result = { ok: true, url: currentUrl() }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'wait',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url,
                            details: {
                                text: body.text ?? null,
                                selector: body.selector ?? null,
                                urlContains: body.urlContains ?? null,
                                ms: body.ms ?? null
                            }
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/reload') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 20_000
                        await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs })
                        const result = { ok: true, url: currentUrl(), title: await page.title() }
                        recordStep({
                            at: new Date().toISOString(),
                            action: 'reload',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: result.url
                        })
                        return Response.json(result)
                    })
                }

                if (req.method === 'POST' && url.pathname === '/screenshot') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const fullPage = body.fullPage === true
                        const selector = typeof body.selector === 'string' && body.selector ? body.selector : null
                        const outRaw = typeof body.outPath === 'string' && body.outPath ? body.outPath : null
                        const name = sanitizeScreenshotName(
                            typeof body.name === 'string' && body.name
                                ? body.name
                                : outRaw
                                    ? basename(outRaw)
                                    : `shot-${Date.now()}`
                        )
                        const filePath = outRaw ? resolve(outRaw) : join(paths.screenshotsDir, `${name}.png`)
                        mkdirSync(dirname(filePath), { recursive: true })

                        const buffer = selector
                            ? await page.locator(selector).first().screenshot({ path: filePath })
                            : await page.screenshot({ path: filePath, fullPage })

                        const sha256 = createHash('sha256').update(buffer).digest('hex')
                        const record: ScreenshotRecord = {
                            name,
                            path: filePath,
                            url: currentUrl(),
                            fullPage,
                            selector,
                            at: new Date().toISOString(),
                            bytes: statSync(filePath).size,
                            sha256
                        }
                        appendJsonl(paths.screenshotsIndex, record)
                        recordStep({
                            at: record.at,
                            action: 'screenshot',
                            ok: true,
                            durationMs: Date.now() - t0,
                            url: record.url,
                            details: { name: record.name, path: record.path, bytes: record.bytes }
                        })
                        return Response.json({ ok: true, screenshot: record })
                    })
                }

                if (req.method === 'POST' && url.pathname === '/assert') {
                    return await serialized(async () => {
                        const t0 = Date.now()
                        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 10_000
                        const texts = Array.isArray(body.text) ? body.text.map(String) : []
                        const notTexts = Array.isArray(body.notText) ? body.notText.map(String) : []
                        const selectors = Array.isArray(body.selector) ? body.selector.map(String) : []
                        const notSelectors = Array.isArray(body.notSelector) ? body.notSelector.map(String) : []
                        const urlContains = typeof body.urlContains === 'string' && body.urlContains ? body.urlContains : null
                        const titleContains = typeof body.titleContains === 'string' && body.titleContains ? body.titleContains : null

                        const checks: AssertionCheck[] = []

                        if (urlContains) {
                            let matched = false
                            try {
                                await page.waitForURL((u) => u.toString().includes(urlContains), { timeout: timeoutMs })
                                matched = true
                            } catch {
                                matched = currentUrl().includes(urlContains)
                            }
                            checks.push({
                                kind: 'url-contains',
                                expected: urlContains,
                                actual: currentUrl(),
                                passed: matched
                            })
                        }

                        if (titleContains) {
                            const actualTitle = await page.title()
                            checks.push({
                                kind: 'title-contains',
                                expected: titleContains,
                                actual: actualTitle,
                                passed: actualTitle.includes(titleContains)
                            })
                        }

                        for (const expectedText of texts) {
                            let found = false
                            try {
                                await page.getByText(expectedText, { exact: false }).first().waitFor({ state: 'visible', timeout: timeoutMs })
                                found = true
                            } catch {
                                const bodyText = await page.locator('body').innerText().catch(() => '')
                                found = bodyText.includes(expectedText)
                            }
                            checks.push({
                                kind: 'text-visible',
                                expected: expectedText,
                                actual: found,
                                passed: found
                            })
                        }

                        for (const expectedSel of selectors) {
                            let found = false
                            try {
                                await page.locator(expectedSel).first().waitFor({ state: 'visible', timeout: timeoutMs })
                                found = true
                            } catch {
                                found = await page.locator(expectedSel).first().isVisible().catch(() => false)
                            }
                            checks.push({
                                kind: 'selector-visible',
                                expected: expectedSel,
                                actual: found,
                                passed: found
                            })
                        }

                        if (notTexts.length > 0) {
                            const bodyText = await page.locator('body').innerText().catch(() => '')
                            for (const forbiddenText of notTexts) {
                                const present = bodyText.includes(forbiddenText)
                                checks.push({
                                    kind: 'text-absent',
                                    expected: forbiddenText,
                                    actual: present ? 'present' : 'absent',
                                    passed: !present
                                })
                            }
                        }

                        for (const forbiddenSel of notSelectors) {
                            const count = await page.locator(forbiddenSel).count()
                            checks.push({
                                kind: 'selector-absent',
                                expected: forbiddenSel,
                                actual: count,
                                passed: count === 0
                            })
                        }

                        if (body.noConsoleErrors === true) {
                            const errors = consoleLog.filter((e) => e.kind === 'console' && e.level === 'error')
                            checks.push({
                                kind: 'no-console-errors',
                                expected: 0,
                                actual: errors.length,
                                passed: errors.length === 0,
                                ...(errors.length > 0 ? { message: errors.slice(0, 3).map((e) => e.text).join(' | ') } : {})
                            })
                        }

                        if (body.noPageErrors === true) {
                            const errors = consoleLog.filter((e) => e.kind === 'pageerror')
                            checks.push({
                                kind: 'no-page-errors',
                                expected: 0,
                                actual: errors.length,
                                passed: errors.length === 0,
                                ...(errors.length > 0 ? { message: errors.slice(0, 3).map((e) => e.text).join(' | ') } : {})
                            })
                        }

                        if (body.noFailedRequests === true) {
                            const failed = networkLog.filter(isActionableNetworkFailure)
                            checks.push({
                                kind: 'no-failed-requests',
                                expected: 0,
                                actual: failed.length,
                                passed: failed.length === 0,
                                ...(failed.length > 0 ? { message: failed.slice(0, 3).map((e) => `${e.method} ${e.url}: ${e.failure}`).join(' | ') } : {})
                            })
                        }

                        if (body.noServerErrors === true) {
                            const serverErrors = networkLog.filter((e) => e.status !== null && e.status >= 500)
                            checks.push({
                                kind: 'no-server-errors',
                                expected: 0,
                                actual: serverErrors.length,
                                passed: serverErrors.length === 0,
                                ...(serverErrors.length > 0 ? { message: serverErrors.slice(0, 3).map((e) => `${e.status} ${e.method} ${e.url}`).join(' | ') } : {})
                            })
                        }

                        if (body.noHttpErrors === true) {
                            const httpErrors = networkLog.filter((e) => e.status !== null && e.status >= 400)
                            checks.push({
                                kind: 'no-http-errors',
                                expected: 0,
                                actual: httpErrors.length,
                                passed: httpErrors.length === 0,
                                ...(httpErrors.length > 0 ? { message: httpErrors.slice(0, 3).map((e) => `${e.status} ${e.method} ${e.url}`).join(' | ') } : {})
                            })
                        }

                        if (checks.length === 0) {
                            return Response.json({ ok: false, error: 'assert requires at least one check flag' }, { status: 400 })
                        }

                        const passed = checks.every((check) => check.passed)
                        const record: AssertionRecord = {
                            id: randomUUID().slice(0, 8),
                            at: new Date().toISOString(),
                            url: currentUrl(),
                            passed,
                            checks
                        }
                        appendJsonl(paths.assertions, record)
                        recordStep({
                            at: record.at,
                            action: 'assert',
                            ok: passed,
                            durationMs: Date.now() - t0,
                            url: record.url,
                            details: { id: record.id, checkCount: checks.length, failedCount: checks.filter((c) => !c.passed).length }
                        })
                        return Response.json({ ok: passed, assertion: record }, { status: passed ? 200 : 200 })
                    })
                }

                return Response.json({ ok: false, error: `Unknown route: ${req.method} ${url.pathname}` }, { status: 404 })
            } catch (error) {
                const message = redact(error instanceof Error ? error.message : String(error))
                recordStep({
                    at: new Date().toISOString(),
                    action: url.pathname.replace(/^\//, ''),
                    ok: false,
                    durationMs: 0,
                    url: currentUrl(),
                    error: message
                })
                return Response.json({ ok: false, error: message }, { status: 500 })
            }
        }
    })

    console.log(`[VerifyDriver] listening on http://127.0.0.1:${config.port} (browser: ${config.browserPath})`)
}

if (import.meta.main) {
    void runServer().catch((error) => {
        console.error('[VerifyDriver] fatal:', error)
        process.exit(1)
    })
}
