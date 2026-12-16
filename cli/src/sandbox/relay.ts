import { spawn } from 'node:child_process'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { PROXY_SOCKET, portSocketName } from './bridge'

/**
 * Inside the sandbox: listen on 127.0.0.1 for each relayed port (and the
 * proxy) and pass every connection to its unix socket, then run the agent.
 * The sandbox's loopback is its own, so the ports can keep their host
 * numbers and the URLs in the MCP config and hook settings stay valid.
 *
 * Usage: sandbox-relay --dir <bridge dir> --cwd <dir> --proxy-port <n> [--port <n>]... --run <command> [args...]
 * (`--run`, not `--`: the CLI's argv normalising strips the first bare `--`.)
 */
export async function runSandboxRelay(argv: string[]): Promise<void> {
    const split = argv.indexOf('--run')
    if (split < 0 || split === argv.length - 1) throw new Error('sandbox-relay: missing --run <command>')
    const own = argv.slice(0, split)
    const [command, ...args] = argv.slice(split + 1) as [string, ...string[]]
    let dir: string | null = null
    // A development CLI runs under `bun --cwd <cli root>`, so the agent's
    // working directory has to be passed along explicitly.
    let cwd: string | null = null
    let proxyPort: number | null = null
    const ports: number[] = []
    for (let i = 0; i < own.length; i += 1) {
        const flag = own[i]
        const value = own[i + 1]
        if (value === undefined) throw new Error(`sandbox-relay: ${flag} needs a value`)
        if (flag === '--dir') dir = value
        else if (flag === '--cwd') cwd = value
        else if (flag === '--proxy-port') proxyPort = Number(value)
        else if (flag === '--port') ports.push(Number(value))
        else throw new Error(`sandbox-relay: unknown option ${flag}`)
        i += 1
    }
    if (!dir || !cwd || !proxyPort) throw new Error('sandbox-relay: --dir, --cwd and --proxy-port are required')

    const forward = (port: number, socketPath: string) => new Promise<Server>((resolve, reject) => {
        const server = createServer((client) => {
            const upstream = connect(socketPath)
            client.pipe(upstream)
            upstream.pipe(client)
            const close = () => {
                client.destroy()
                upstream.destroy()
            }
            client.on('error', close)
            upstream.on('error', close)
        })
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => resolve(server))
    })
    await forward(proxyPort, join(dir, PROXY_SOCKET))
    for (const port of ports) await forward(port, join(dir, portSocketName(port)))

    const child = spawn(command, args, { stdio: 'inherit', cwd })
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
        process.on(signal, () => child.kill(signal))
    }
    child.on('error', (error) => {
        console.error(`sandbox-relay: ${error.message}`)
        process.exit(127)
    })
    child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 1)))
}
