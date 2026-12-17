#!/usr/bin/env bun
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer, type Plugin, type PluginOption, type UserConfig } from 'vite'

function flattenPlugins(options: PluginOption[] | undefined): Plugin[] {
    if (!options) return []
    const out: Plugin[] = []
    const visit = (item: PluginOption): void => {
        if (!item) return
        if (Array.isArray(item)) {
            for (const child of item) visit(child)
        } else if (typeof item === 'object' && 'name' in item) {
            out.push(item as Plugin)
        }
    }
    for (const opt of options) visit(opt)
    return out
}

function pwaDevStubPlugin(): Plugin {
    const virtualId = 'virtual:pwa-register'
    const resolvedId = '\0virtual:pwa-register'
    return {
        name: 'verify-pwa-stub',
        resolveId(id) {
            if (id === virtualId) return resolvedId
            return null
        },
        load(id) {
            if (id === resolvedId) {
                return 'export function registerSW() { return async () => {} }\n'
            }
            return null
        }
    }
}

function readArg(argv: string[], name: string): string {
    const idx = argv.indexOf(name)
    if (idx < 0 || !argv[idx + 1]) {
        throw new Error(`webServer requires ${name} <value>`)
    }
    return argv[idx + 1]
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2)
    const port = Number(readArg(argv, '--port'))
    const hubUrl = readArg(argv, '--hub-url')
    const webRoot = resolve(readArg(argv, '--web-root'))

    if (!Number.isInteger(port) || port <= 0) {
        throw new Error(`Invalid --port: ${port}`)
    }

    process.env.VITE_HUB_PROXY = hubUrl

    // Import web/vite.config.ts after setting VITE_HUB_PROXY so its proxy target binds to our isolated hub.
    const configUrl = pathToFileURL(join(webRoot, 'vite.config.ts')).href
    const loaded = await import(configUrl) as { default: UserConfig }
    const baseConfig = loaded.default

    // Strip vite-plugin-pwa in isolated dev mode (avoids dev-sw eval noise and extra SW builds);
    // `--mode built` exercises the real built sw.js served by hub.
    const plugins = [
        ...flattenPlugins(baseConfig.plugins).filter((plugin) => !plugin.name.startsWith('vite-plugin-pwa')),
        pwaDevStubPlugin()
    ]

    // Disable file watching (`configFile: false`, `watch: null`) so verify runs
    // never exhaust Linux `fs.inotify.max_user_instances` on busy multi-agent hosts.
    const server = await createServer({
        ...baseConfig,
        plugins,
        configFile: false,
        root: webRoot,
        server: {
            ...baseConfig.server,
            host: '127.0.0.1',
            port,
            strictPort: true,
            hmr: false,
            watch: null,
            proxy: {
                '/api': {
                    target: hubUrl,
                    changeOrigin: true
                },
                '/socket.io': {
                    target: hubUrl,
                    ws: true
                }
            }
        }
    })

    await server.listen()
    console.log(`[VerifyWeb] listening on http://127.0.0.1:${port} -> ${hubUrl}`)

    const shutdown = async () => {
        try {
            await server.close()
        } catch {
            // Ignore close errors during shutdown
        }
        process.exit(0)
    }

    process.on('SIGTERM', () => void shutdown())
    process.on('SIGINT', () => void shutdown())
}

void main().catch((error) => {
    console.error('[VerifyWeb] fatal:', error)
    process.exit(1)
})
