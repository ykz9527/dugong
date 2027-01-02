import { describe, it, expect } from 'vitest'
import { request } from 'node:http'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHookEndpointFile } from '@/modules/common/hooks/hookEndpointFile'
import { startHookServer, type SessionHookData } from './startHookServer'

const sendHookRequest = async (port: number, body: string, token?: string, path = '/hook/session-start'): Promise<{ statusCode?: number; body: string }> => {
    return await new Promise((resolve, reject) => {
        const headers: Record<string, string | number> = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
        }
        if (token) {
            headers['x-hapi-hook-token'] = token
        }

        const req = request({
            host: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers
        }, (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk) => chunks.push(chunk as Buffer))
            res.on('error', reject)
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    body: Buffer.concat(chunks).toString('utf-8')
                })
            })
        })

        req.on('error', reject)
        req.end(body)
    })
}

describe('startHookServer', () => {
    it('forwards session hook payload to callback', async () => {
        let received: { sessionId?: string; data?: SessionHookData } = {}
        const server = await startHookServer({
            onSessionHook: (sessionId, data) => {
                received = { sessionId, data }
            }
        })

        try {
            const body = JSON.stringify({ session_id: 'session-123', extra: 'ok' })
            const response = await sendHookRequest(server.port, body, server.token)
            expect(response.statusCode).toBe(200)
        } finally {
            server.stop()
        }

        expect(received.sessionId).toBe('session-123')
        expect(received.data?.session_id).toBe('session-123')
    })

    it('returns 400 for invalid JSON payloads', async () => {
        let hookCalled = false
        const server = await startHookServer({
            onSessionHook: () => {
                hookCalled = true
            }
        })

        try {
            const response = await sendHookRequest(server.port, '{"session_id":', server.token)
            expect(response.statusCode).toBe(400)
            expect(response.body).toBe('invalid json')
        } finally {
            server.stop()
        }

        expect(hookCalled).toBe(false)
    })

    it('returns 422 when session_id is missing', async () => {
        let hookCalled = false
        const server = await startHookServer({
            onSessionHook: () => {
                hookCalled = true
            }
        })

        try {
            const body = JSON.stringify({ extra: 'ok' })
            const response = await sendHookRequest(server.port, body, server.token)
            expect(response.statusCode).toBe(422)
            expect(response.body).toBe('missing session_id')
        } finally {
            server.stop()
        }

        expect(hookCalled).toBe(false)
    })

    it('returns 401 when hook token is missing', async () => {
        let hookCalled = false
        const server = await startHookServer({
            onSessionHook: () => {
                hookCalled = true
            }
        })

        try {
            const body = JSON.stringify({ session_id: 'session-123' })
            const response = await sendHookRequest(server.port, body)
            expect(response.statusCode).toBe(401)
            expect(response.body).toBe('unauthorized')
        } finally {
            server.stop()
        }

        expect(hookCalled).toBe(false)
    })

    describe('pre-tool-use', () => {
        const sendPreToolUse = (port: number, payload: unknown, token?: string) =>
            sendHookRequest(port, JSON.stringify(payload), token, '/hook/pre-tool-use')

        it('forwards the tool call to onPreToolUse and returns its decision', async () => {
            let received: unknown = null
            const server = await startHookServer({
                onSessionHook: () => {},
                onPreToolUse: async (data) => {
                    received = data
                    return { permissionDecision: 'deny', reason: 'not allowed' }
                }
            })

            try {
                const response = await sendPreToolUse(
                    server.port,
                    { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'tc-1', hook_event_name: 'PreToolUse' },
                    server.token
                )
                expect(response.statusCode).toBe(200)
                expect(JSON.parse(response.body)).toEqual({ permissionDecision: 'deny', reason: 'not allowed' })
            } finally {
                server.stop()
            }

            expect((received as { tool_name?: string }).tool_name).toBe('Bash')
        })

        it('allows by default when no onPreToolUse handler is wired', async () => {
            const server = await startHookServer({ onSessionHook: () => {} })
            try {
                const response = await sendPreToolUse(
                    server.port,
                    { tool_name: 'Bash', tool_use_id: 'tc-2' },
                    server.token
                )
                expect(response.statusCode).toBe(200)
                expect(JSON.parse(response.body)).toEqual({ permissionDecision: 'allow' })
            } finally {
                server.stop()
            }
        })

        it('fails closed (deny) when the handler throws', async () => {
            const server = await startHookServer({
                onSessionHook: () => {},
                onPreToolUse: async () => {
                    throw new Error('bridge down')
                }
            })
            try {
                const response = await sendPreToolUse(server.port, { tool_name: 'Write', tool_use_id: 'tc-3' }, server.token)
                expect(response.statusCode).toBe(200)
                expect(JSON.parse(response.body).permissionDecision).toBe('deny')
            } finally {
                server.stop()
            }
        })

        it('returns 401 when the token is missing', async () => {
            let called = false
            const server = await startHookServer({
                onSessionHook: () => {},
                onPreToolUse: async () => {
                    called = true
                    return { permissionDecision: 'allow' }
                }
            })
            try {
                const response = await sendPreToolUse(server.port, { tool_name: 'Bash' })
                expect(response.statusCode).toBe(401)
            } finally {
                server.stop()
            }
            expect(called).toBe(false)
        })
    })

    describe('agy-pre-invocation (legacy no-op route)', () => {
        const sendAgyInvocation = (port: number, payload: unknown, token?: string) =>
            sendHookRequest(port, JSON.stringify(payload), token, '/hook/agy-pre-invocation')

        it('responds 200 without a handler (legacy PTY hook configs must never block agy)', async () => {
            const server = await startHookServer({ onSessionHook: () => {} })
            try {
                const response = await sendAgyInvocation(
                    server.port,
                    { conversationId: 'brain-1', invocationNum: 0, modelName: 'gemini-3.5-flash' },
                    server.token
                )
                expect(response.statusCode).toBe(200)
            } finally {
                server.stop()
            }
        })

        it('responds 200 even without a token (route is a no-op, not a security boundary)', async () => {
            const server = await startHookServer({ onSessionHook: () => {} })
            try {
                const response = await sendAgyInvocation(server.port, { conversationId: 'brain-2' })
                expect(response.statusCode).toBe(200)
            } finally {
                server.stop()
            }
        })
    })

    describe('endpoint.env lifecycle', () => {
        it('writes live port and token to endpointFilePath on startup and cleans it up on stop', async () => {
            const tempDir = mkdtempSync(join(tmpdir(), 'dugong-hook-server-'))
            const endpointFilePath = join(tempDir, 'claude-sess-1.endpoint.env')

            try {
                const server = await startHookServer({
                    endpointFilePath,
                    onSessionHook: () => {}
                })

                try {
                    expect(server.endpointFilePath).toBe(endpointFilePath)
                    expect(readHookEndpointFile(endpointFilePath)).toEqual({
                        port: server.port,
                        token: server.token
                    })
                    if (process.platform !== 'win32') {
                        expect(statSync(endpointFilePath).mode & 0o777).toBe(0o600)
                    }
                } finally {
                    server.stop()
                }

                expect(existsSync(endpointFilePath)).toBe(false)
            } finally {
                rmSync(tempDir, { recursive: true, force: true })
            }
        })

        it('overwrites endpointFilePath on restart and prevents stopping the old server from deleting the new endpoint', async () => {
            const tempDir = mkdtempSync(join(tmpdir(), 'dugong-hook-restart-'))
            const endpointFilePath = join(tempDir, 'claude-sess-restart.endpoint.env')

            try {
                const first = await startHookServer({
                    endpointFilePath,
                    onSessionHook: () => {}
                })
                const second = await startHookServer({
                    endpointFilePath,
                    onSessionHook: () => {}
                })

                try {
                    expect(second.port).not.toBe(first.port)
                    expect(second.token).not.toBe(first.token)
                    expect(readHookEndpointFile(endpointFilePath)).toEqual({
                        port: second.port,
                        token: second.token
                    })

                    first.stop()
                    expect(readHookEndpointFile(endpointFilePath)).toEqual({
                        port: second.port,
                        token: second.token
                    })
                } finally {
                    first.stop()
                    second.stop()
                }

                expect(existsSync(endpointFilePath)).toBe(false)
            } finally {
                rmSync(tempDir, { recursive: true, force: true })
            }
        })
    })
})
