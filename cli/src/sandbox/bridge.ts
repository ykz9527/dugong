import { chmodSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { logger } from '@/ui/logger'

/**
 * Host side of the bugfix sandbox's network. The sandbox has no network
 * namespace of its own to route through (on this kind of host only bwrap may
 * create namespaces), so it gets none: every connection out goes through a
 * unix socket in `dir`, bind-mounted in.
 *
 * - `port-<n>.sock` → 127.0.0.1:<n> on the host: the session's own MCP and
 *   hook servers, and nothing else on loopback (not the runner's control
 *   port, not other sessions' MCP servers, not the hub).
 * - `proxy.sock` → an HTTP CONNECT proxy that only opens tunnels to the
 *   allowed domains (the model API, the npm registry).
 */

export const PROXY_SOCKET = 'proxy.sock'
export const portSocketName = (port: number) => `port-${port}.sock`

/** `*.example.com` matches subdomains only; `example.com` matches itself. */
export function isAllowedHost(host: string, allowed: readonly string[]): boolean {
    const name = host.toLowerCase().replace(/\.$/, '')
    // An IP literal could be anything, including the host's LAN.
    if (/^[\d.]+$/.test(name) || name.includes(':') || name === 'localhost') return false
    return allowed.some((pattern) => {
        const rule = pattern.toLowerCase().trim()
        if (!rule) return false
        if (rule.startsWith('*.')) return name.endsWith(rule.slice(1))
        return name === rule
    })
}

/** `host:port` from a CONNECT request line, or null. Only 443 is tunnelled. */
export function parseConnectTarget(head: string): { host: string; port: number } | null {
    const match = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]\r\n/i.exec(head)
    if (!match) return null
    const port = Number(match[2])
    if (port !== 443) return null
    return { host: match[1] as string, port }
}

function pipeTogether(a: Socket, b: Socket): void {
    a.pipe(b)
    b.pipe(a)
    const close = () => {
        a.destroy()
        b.destroy()
    }
    a.on('error', close)
    b.on('error', close)
    a.on('close', close)
    b.on('close', close)
}

function listen(server: Server, path: string): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => {
            server.off('error', reject)
            chmodSync(path, 0o600)
            resolve()
        })
    })
}

function proxyServer(allowedDomains: readonly string[]): Server {
    return createServer((client) => {
        let head = ''
        const onData = (chunk: Buffer) => {
            head += chunk.toString('latin1')
            const end = head.indexOf('\r\n\r\n')
            if (end < 0) {
                if (head.length > 8192) client.destroy()
                return
            }
            client.off('data', onData)
            const target = parseConnectTarget(head)
            if (!target || !isAllowedHost(target.host, allowedDomains)) {
                logger.debug(`[sandbox] refused ${head.split('\r\n')[0]}`)
                client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
                return
            }
            const rest = Buffer.from(head.slice(end + 4), 'latin1')
            const upstream = connect(target.port, target.host, () => {
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
                if (rest.length > 0) upstream.write(rest)
                pipeTogether(client, upstream)
            })
            upstream.once('error', () => {
                if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
            })
        }
        client.on('data', onData)
        client.on('error', () => client.destroy())
    })
}

function loopbackRelay(port: number): Server {
    return createServer((client) => {
        const upstream = connect(port, '127.0.0.1')
        pipeTogether(client, upstream)
    })
}

export type SandboxBridge = { dir: string; close: () => void }

export async function startSandboxBridge(opts: {
    dir: string
    loopbackPorts: readonly number[]
    allowedDomains: readonly string[]
}): Promise<SandboxBridge> {
    const servers: Server[] = []
    const proxy = proxyServer(opts.allowedDomains)
    await listen(proxy, join(opts.dir, PROXY_SOCKET))
    servers.push(proxy)
    for (const port of opts.loopbackPorts) {
        const relay = loopbackRelay(port)
        await listen(relay, join(opts.dir, portSocketName(port)))
        servers.push(relay)
    }
    return {
        dir: opts.dir,
        close: () => {
            for (const server of servers) server.close()
        }
    }
}
