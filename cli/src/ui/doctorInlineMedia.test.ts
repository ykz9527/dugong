import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_CALLER_SESSION_HEADER } from '@/modules/pingPeer/pingPeer'
import {
    collectInlineMediaSessionBridges,
    formatInlineMediaCommand,
    inlineMediaHelperScriptPath,
    runDoctorInlineMedia,
    shellSingleQuote,
} from './doctorInlineMedia'

describe('doctorInlineMedia', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('formatInlineMediaCommand uses repo scripts path', () => {
        const script = inlineMediaHelperScriptPath()
        expect(formatInlineMediaCommand(script, '341fe421')).toContain(
            "bun scripts/tooling/dugong-display-image.mjs '341fe421'"
        )
    })

    it('formatInlineMediaCommand shell-quotes paths with spaces and metacharacters', () => {
        const cmd = formatInlineMediaCommand(
            '/tmp/my repo/cli/src/ui/doctorInlineMedia.ts',
            'abc12345',
            '/tmp/my pics/shot.png',
        )
        // scriptPath is cli/src/ui/... → repo root is three levels up (cli)
        expect(cmd).toContain("cd '/tmp/my repo/cli'")
        expect(cmd).toContain("'abc12345'")
        expect(cmd).toContain("'/tmp/my pics/shot.png'")
    })

    it('shellSingleQuote escapes embedded single quotes for POSIX', () => {
        expect(shellSingleQuote("it's")).toBe(`'it'"'"'s'`)
        expect(shellSingleQuote('$(echo hi)')).toBe("'$(echo hi)'")
    })

    it('collectInlineMediaSessionBridges uses /cli/peers/sessions directly with CLI_API_TOKEN (no /api/auth)', async () => {
        const sessionId = '341fe421-1111-4111-8111-111111111111'
        const calls: Array<{ url: string; headers?: Record<string, string> }> = []
        const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input)
            const headers = init?.headers as Record<string, string> | undefined
            calls.push({ url, headers })
            if (url.includes('/api/auth')) {
                return new Response(JSON.stringify({ code: 'password_auth_required' }), { status: 403 })
            }
            if (url.endsWith('/cli/peers/sessions?limit=200')) {
                return new Response(JSON.stringify({
                    sessions: [{
                        id: sessionId,
                        active: true,
                        metadata: { name: 'Dev', flavor: 'codex', hapiMcpUrl: 'http://127.0.0.1:4123/mcp' }
                    }]
                }), { status: 200 })
            }
            if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                return new Response(JSON.stringify({
                    session: {
                        id: sessionId,
                        active: true,
                        metadata: {
                            name: 'Dev',
                            flavor: 'codex',
                            path: '/home/kzz/repo',
                            hapiMcpUrl: 'http://127.0.0.1:4123/mcp'
                        }
                    }
                }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        })

        const bridges = await collectInlineMediaSessionBridges('cli-tok', {
            apiUrl: 'http://hub.test',
            callerSessionId: 'caller-99',
            fetchImpl: mockFetch as unknown as typeof fetch
        })

        expect(bridges).toEqual([{
            id: sessionId,
            prefix: '341fe421',
            flavor: 'codex',
            hapiMcpUrl: 'http://127.0.0.1:4123/mcp',
            listShowsMcpUrl: true,
            path: '/home/kzz/repo',
            name: 'Dev'
        }])
        expect(calls.some((c) => c.url.includes('/api/auth'))).toBe(false)
        for (const call of calls) {
            expect(call.headers?.Authorization).toBe('Bearer cli-tok')
            expect(call.headers?.[CLI_CALLER_SESSION_HEADER]).toBe('caller-99')
        }
    })

    it('runDoctorInlineMedia succeeds when /api/auth returns 403 password_auth_required and fails on invalid CLI token', async () => {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const sessionId = '341fe421-1111-4111-8111-111111111111'
        const okFetch = vi.fn(async (input: string | URL | Request) => {
            const url = String(input)
            if (url.includes('/api/auth')) {
                return new Response(JSON.stringify({ code: 'password_auth_required' }), { status: 403 })
            }
            if (url.endsWith('/cli/peers/sessions?limit=200')) {
                return new Response(JSON.stringify({
                    sessions: [{ id: sessionId, active: true, metadata: { hapiMcpUrl: 'http://127.0.0.1:4123/mcp' } }]
                }), { status: 200 })
            }
            if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                return new Response(JSON.stringify({
                    session: { id: sessionId, active: true, metadata: { name: 'Dev', hapiMcpUrl: 'http://127.0.0.1:4123/mcp' } }
                }), { status: 200 })
            }
            return new Response('not found', { status: 404 })
        })

        const okCode = await runDoctorInlineMedia({
            accessToken: 'cli-tok',
            apiUrl: 'http://hub.test',
            fetchImpl: okFetch as unknown as typeof fetch
        })
        expect(okCode).toBe(0)

        const badFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 }))
        const badCode = await runDoctorInlineMedia({
            accessToken: 'wrong-tok',
            apiUrl: 'http://hub.test',
            fetchImpl: badFetch as unknown as typeof fetch
        })
        expect(badCode).toBe(1)
        logSpy.mockRestore()
    })
})
