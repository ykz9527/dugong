import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants } from 'node:zlib'
import { shareTargetPathnameFromBase } from './src/lib/sharePath'

function spaFallback(): Plugin {
    return {
        name: 'spa-fallback',
        configureServer(server) {
            server.middlewares.use((req, _res, next) => {
                const url = (req.url ?? '').split('?')[0]
                if (url === '/' || url === '' || url.includes('.') || url.startsWith('/@') || url.startsWith('/api') || url.startsWith('/socket.io') || url.startsWith('/src/')) {
                    next()
                    return
                }
                req.url = '/index.html'
                next()
            })
        }
    }
}

/**
 * What the service worker precaches: the shell and the screens people open
 * every day, found by walking the bundle's static imports from them.
 *
 * Precaching all ~9 MB (diagram renderers, every shiki grammar, KaTeX fonts
 * in three formats, voice SDKs) meant a phone pulled the lot over the relay
 * after its first visit and after every deploy, competing with the requests
 * the user was waiting on. The rest is cached the first time it is used.
 */
const PRECACHED_LAZY_MODULES = [
    /\/src\/components\/SessionChat\.tsx$/,
    /\/src\/components\/NewSession\/index\.tsx?$/,
    /\/src\/components\/Assistant\/AssistantPanel\.tsx$/,
    /\/src\/components\/Tasks\/TaskDetailPanel\.tsx$/,
    /\/src\/routes\/(?!sessions\/terminal)/
]
const precachedAssets = new Set<string>()

function collectPrecachedAssets(): Plugin {
    return {
        name: 'collect-precached-assets',
        apply: 'build',
        generateBundle(_options, bundle) {
            precachedAssets.clear()
            const visit = (fileName: string) => {
                const chunk = bundle[fileName]
                if (!chunk || precachedAssets.has(fileName)) return
                precachedAssets.add(fileName)
                if (chunk.type !== 'chunk') return
                chunk.imports.forEach(visit)
                chunk.viteMetadata?.importedCss.forEach(visit)
                chunk.viteMetadata?.importedAssets.forEach(visit)
            }
            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== 'chunk') continue
                const id = chunk.facadeModuleId ?? ''
                if (chunk.isEntry || PRECACHED_LAZY_MODULES.some((pattern) => pattern.test(id))) {
                    visit(chunk.fileName)
                }
            }
        }
    }
}

const brotli = promisify(brotliCompress)

/**
 * Write a max-quality brotli copy (`x.js.br`) next to every script and
 * stylesheet. The hub serves it to browsers that accept br: ~15% fewer bytes
 * than gzip, compressed once here rather than per request.
 */
function brotliAssets(): Plugin {
    let outDir = ''
    return {
        name: 'brotli-assets',
        apply: 'build',
        configResolved(config) {
            outDir = resolve(config.root, config.build.outDir)
        },
        async writeBundle(_options, bundle) {
            await Promise.all(Object.keys(bundle)
                .filter((fileName) => /\.(js|css|svg)$/.test(fileName))
                .map(async (fileName) => {
                    const path = join(outDir, fileName)
                    const source = readFileSync(path)
                    if (source.length < 1024) return
                    const compressed = await brotli(source, {
                        params: {
                            [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
                            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length
                        }
                    })
                    await writeFile(`${path}.br`, compressed)
                }))
        }
    }
}

const VERIFY_FEATURE_MAP_VIRTUAL_ID = 'virtual:verify-feature-map'
const RESOLVED_VERIFY_FEATURE_MAP_ID = `\0${VERIFY_FEATURE_MAP_VIRTUAL_ID}`

function parseMarkdownSection(content: string, heading: string): string {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const startMatch = new RegExp(`^##\\s+${escaped}\\s*$`, 'm').exec(content)
    if (!startMatch) return ''
    const rest = content.slice(startMatch.index + startMatch[0].length)
    const nextMatch = /^##\s+/m.exec(rest)
    return (nextMatch ? rest.slice(0, nextMatch.index) : rest).trim()
}

function parseBulletLines(section: string): string[] {
    return section
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('- '))
        .map((line) => line.slice(2).trim())
        .filter(Boolean)
}

function loadVerifyFeatureMapPayload(repoRoot: string): string {
    const featuresDir = resolve(repoRoot, 'docs/verify/references/features')
    const journeysPath = resolve(repoRoot, 'docs/verify/references/journeys.md')
    const features: Array<{
        file: string
        id: string
        title: string
        routes: string[]
        components: string[]
        subFeatures: string[]
        howToReach: string[]
        howToDrive: string
        pitfalls: string[]
    }> = []

    if (existsSync(featuresDir)) {
        const files = readdirSync(featuresDir).filter((name) => name.endsWith('.md')).sort()
        for (const file of files) {
            const raw = readFileSync(join(featuresDir, file), 'utf8')
            let id = file.replace(/\.md$/, '')
            const routes: string[] = []
            const components: string[] = []
            const fm = /^---\n([\s\S]*?)\n---/.exec(raw)
            if (fm) {
                let listKey: 'routes' | 'components' | null = null
                for (const line of fm[1].split('\n')) {
                    const trimmed = line.trimEnd()
                    if (/^id:\s*/.test(trimmed)) {
                        id = trimmed.replace(/^id:\s*/, '').trim() || id
                        listKey = null
                    } else if (/^routes:\s*$/.test(trimmed)) {
                        listKey = 'routes'
                    } else if (/^components:\s*$/.test(trimmed)) {
                        listKey = 'components'
                    } else if (listKey && /^\s+-\s+/.test(trimmed)) {
                        const value = trimmed.replace(/^\s+-\s+/, '').trim()
                        if (value) {
                            if (listKey === 'routes') routes.push(value)
                            else components.push(value)
                        }
                    } else if (/^[a-zA-Z0-9_-]+:/.test(trimmed)) {
                        listKey = null
                    }
                }
            }
            const titleMatch = /^#\s+(.+)$/m.exec(raw)
            const title = titleMatch ? titleMatch[1].trim() : id
            features.push({
                file,
                id,
                title,
                routes,
                components,
                subFeatures: parseBulletLines(parseMarkdownSection(raw, '子功能')),
                howToReach: parseBulletLines(parseMarkdownSection(raw, '怎么到达')),
                howToDrive: parseMarkdownSection(raw, '怎么驱动'),
                pitfalls: parseBulletLines(parseMarkdownSection(raw, '哪里容易骗人')),
            })
        }
    }

    const journeys: Array<{ id: string; title: string; summary: string }> = []
    if (existsSync(journeysPath)) {
        const raw = readFileSync(journeysPath, 'utf8')
        const headingRe = /^##\s+(.+)$/gm
        const headings: Array<{ title: string; start: number; end: number }> = []
        for (const m of raw.matchAll(headingRe)) {
            headings.push({ title: m[1].trim(), start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
        }
        for (let i = 0; i < headings.length; i += 1) {
            const current = headings[i]
            const nextStart = i + 1 < headings.length ? headings[i + 1].start : raw.length
            const body = raw.slice(current.end, nextStart).trim()
            const firstLine = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('```')) ?? ''
            journeys.push({
                id: `journey-${i + 1}`,
                title: current.title,
                summary: firstLine.replace(/^[-*]\s+/, ''),
            })
        }
    }

    return `export const verifyFeatureMap = ${JSON.stringify(features)};\nexport const verifyJourneys = ${JSON.stringify(journeys)};\n`
}

function verifyFeatureMapPlugin(): Plugin {
    const repoRoot = resolve(__dirname, '..')
    return {
        name: 'verify-feature-map',
        resolveId(id) {
            if (id === VERIFY_FEATURE_MAP_VIRTUAL_ID) return RESOLVED_VERIFY_FEATURE_MAP_ID
            return null
        },
        load(id) {
            if (id === RESOLVED_VERIFY_FEATURE_MAP_ID) {
                return loadVerifyFeatureMapPayload(repoRoot)
            }
            return null
        },
    }
}

const base = process.env.VITE_BASE_URL || '/'
const shareAction = shareTargetPathnameFromBase(base)
const hubTarget = process.env.VITE_HUB_PROXY || 'http://127.0.0.1:3006'
const appVersion = readAppVersion()

function readAppVersion(): string {
    const buildInfoPath = resolve(__dirname, '../shared/src/buildInfo.ts')
    const buildInfo = readFileSync(buildInfoPath, 'utf8')
    const match = buildInfo.match(/export const APP_VERSION = ['"]([^'"]+)['"]/)

    if (!match) {
        throw new Error(`Could not read APP_VERSION from ${buildInfoPath}`)
    }

    return match[1]
}

function getVendorChunkName(id: string): string | undefined {
    if (!id.includes('/node_modules/') && !id.startsWith('\0commonjsHelpers')) {
        return undefined
    }

    // What the first screen shares with the chat UI. Left to rollup, these
    // land in the manual chunk that first pulls them in (vendor-assistant),
    // and the entry then preloads that whole chat-UI chunk to get React.
    if (id.startsWith('\0commonjsHelpers') || /\/node_modules\/(react|react-dom|scheduler|use-sync-external-store|@radix-ui)\//.test(id)) {
        return 'vendor-core'
    }

    if (id.includes('/node_modules/@xterm/')) {
        return 'vendor-terminal'
    }

    if (
        id.includes('/node_modules/@assistant-ui/')
        || id.includes('/node_modules/remark-gfm/')
        || id.includes('/node_modules/hast-util-to-jsx-runtime/')
    ) {
        return 'vendor-assistant'
    }

    if (id.includes('/node_modules/@elevenlabs/react/')) {
        return 'vendor-voice'
    }

    return undefined
}

export default defineConfig({
    appType: 'spa',
    define: {
        __APP_VERSION__: JSON.stringify(appVersion),
    },
    server: {
        host: true,
        proxy: {
            '/api': {
                target: hubTarget,
                changeOrigin: true
            },
            '/socket.io': {
                target: hubTarget,
                ws: true
            }
        }
    },
    plugins: [
        react(),
        verifyFeatureMapPlugin(),
        spaFallback(),
        collectPrecachedAssets(),
        brotliAssets(),
        VitePWA({
            // User-controlled reload avoids mid-session surprise reloads (autoUpdate reloads all tabs).
            registerType: 'prompt',
            includeAssets: ['favicon.ico', 'apple-touch-icon-180x180.png', 'mask-icon.svg'],
            strategies: 'injectManifest',
            srcDir: 'src',
            filename: 'sw.ts',
            manifest: {
                name: 'dugong',
                short_name: 'dugong',
                description: 'AI-powered development assistant',
                theme_color: '#fcfcfb',
                background_color: '#fcfcfb',
                display: 'standalone',
                orientation: 'portrait',
                scope: base,
                start_url: base,
                icons: [
                    {
                        src: 'pwa-64x64.png',
                        sizes: '64x64',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-192x192.png',
                        sizes: '192x192',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-512x512.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-maskable-192x192.png',
                        sizes: '192x192',
                        type: 'image/png',
                        purpose: 'maskable'
                    },
                    {
                        src: 'pwa-maskable-512x512.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'maskable'
                    }
                ],
                // Web Share Target — Android Chrome routes POSTs to /share
                // when the user picks dugong in the system share sheet. The
                // service worker (`web/src/sw.ts`) intercepts POST /share,
                // stashes the multipart payload in IndexedDB, and 303-
                // redirects to /share?id=<transferId> for the SPA picker.
                // `*/*` is the broad fallback; explicit MIME prefixes stay
                // first because some Chrome versions only honor declared
                // prefixes when surfacing in the share sheet.
                share_target: {
                    action: shareAction,
                    method: 'POST',
                    enctype: 'multipart/form-data',
                    params: {
                        title: 'title',
                        text: 'text',
                        url: 'url',
                        files: [
                            {
                                name: 'files',
                                accept: [
                                    'image/*',
                                    'application/pdf',
                                    'text/*',
                                    'application/json',
                                    'application/zip',
                                    '*/*'
                                ]
                            }
                        ]
                    }
                }
            },
            injectManifest: {
                globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
                // Keep the entry chunk in the precache however large it grows.
                maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
                manifestTransforms: [async (entries) => ({
                    manifest: entries.filter((entry) => !entry.url.startsWith('assets/') || precachedAssets.has(entry.url)),
                    warnings: []
                })]
            },
            devOptions: {
                enabled: true,
                type: 'module'
            }
        })
    ],
    base,
    optimizeDeps: {
        // dev 下 VitePWA 会给每个页面注入 service worker 注册，而 sw.ts 里的
        // workbox 依赖要等 SW 真正注册后才被 Vite 发现，触发一次「optimized
        // dependencies changed → reloading」的整页刷新。这个刷新会打断当时
        // 正在跑的 e2e（表现为元素凭空消失）。提前声明即可在启动时一次预构建。
        include: [
            'workbox-precaching',
            'workbox-routing',
            'workbox-strategies',
            'workbox-expiration'
        ]
    },
    resolve: {
        // 单例 React 兜底：workspace 里个别依赖（如 @radix-ui/react-popover）
        // 没被链进 web/node_modules，只能从仓库根解析，于是拿到与应用代码
        // 不同的那份 react 实例。两份 React 同时存在会让带 hook 的第三方
        // 组件在渲染时抛 "Invalid hook call"，并连累整棵 React 树卸载。
        dedupe: ['react', 'react-dom'],
        alias: {
            '@': resolve(__dirname, 'src')
        }
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        rollupOptions: {
            output: {
                manualChunks(id) {
                    return getVendorChunkName(id)
                }
            }
        }
    }
})
