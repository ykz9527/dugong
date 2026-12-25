import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    CLI_CALLER_SESSION_HEADER,
    PingPeerError,
    formatInspectPeerReport,
    inspectPeer,
    type PingPeerSessionSummary
} from './pingPeer'

type MockResponse = {
    status: number
    data: unknown
}

type MockRequestConfig = {
    params?: Record<string, unknown>
    headers?: Record<string, string>
}

function createHttpMock(handlers: {
    post?: (url: string, body?: unknown, config?: MockRequestConfig) => MockResponse | Promise<MockResponse>
    get?: (url: string, config?: MockRequestConfig) => MockResponse | Promise<MockResponse>
}) {
    return {
        post: vi.fn(async (url: string, body?: unknown, config?: MockRequestConfig) => {
            if (!handlers.post) {
                throw new Error(`unexpected POST ${url}`)
            }
            return handlers.post(url, body, config)
        }),
        get: vi.fn(async (url: string, config?: MockRequestConfig) => {
            if (!handlers.get) {
                throw new Error(`unexpected GET ${url}`)
            }
            return handlers.get(url, config)
        })
    }
}

describe('inspectPeer', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('loads metadata and recent messages via /cli/peers without calling /api/auth or resume', async () => {
        const sessionId = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
        const seenHeaders: Array<Record<string, string> | undefined> = []
        const http = createHttpMock({
            get: (url, config) => {
                seenHeaders.push(config?.headers)
                if (url.endsWith('/cli/peers/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: false,
                                updatedAt: 1_700_000_000_000,
                                metadata: {
                                    name: 'hub runner version governance',
                                    flavor: 'cursor',
                                    path: '/home/heavygee/coding/hapi'
                                }
                            } satisfies PingPeerSessionSummary]
                        }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: false,
                                thinking: false,
                                updatedAt: 1_700_000_000_000,
                                metadata: {
                                    name: 'hub runner version governance',
                                    flavor: 'cursor',
                                    path: '/home/heavygee/coding/hapi',
                                    lifecycleState: 'archived'
                                }
                            }
                        }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 30 })
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'm1',
                                    createdAt: 1_700_000_000_100,
                                    content: {
                                        role: 'user',
                                        content: { text: 'status on runner versions?' }
                                    }
                                },
                                {
                                    id: 'm2',
                                    createdAt: 1_700_000_000_200,
                                    content: {
                                        role: 'agent',
                                        content: {
                                            type: 'codex',
                                            data: {
                                                type: 'message',
                                                message: 'Looking into it.'
                                            }
                                        }
                                    }
                                }
                            ],
                            page: { hasMore: false }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            callerSessionId: 'caller-sess-1',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.sessionId).toBe(sessionId)
        expect(result.name).toBe('hub runner version governance')
        expect(result.active).toBe(false)
        expect(result.flavor).toBe('cursor')
        expect(result.path).toBe('/home/heavygee/coding/hapi')
        expect(result.messages).toHaveLength(2)
        expect(result.messages[0]).toMatchObject({
            role: 'user',
            text: 'status on runner versions?'
        })
        expect(result.messages[1]?.text).toContain('Looking into it.')

        // Read-only CLI plane: never calls /api/auth or /resume
        expect(http.post).toHaveBeenCalledTimes(0)
        expect(seenHeaders).toHaveLength(3)
        for (const h of seenHeaders) {
            expect(h?.Authorization).toBe('Bearer tok')
            expect(h?.[CLI_CALLER_SESSION_HEADER]).toBe('caller-sess-1')
        }
    })

    it('respects messageLimit and refuses empty prefix', async () => {
        await expect(inspectPeer({
            sessionIdPrefix: '  ',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: createHttpMock({}) as never
        })).rejects.toMatchObject({ code: 'bad_args' } satisfies Partial<PingPeerError>)

        const sessionId = 'aaaaaaaa-1111-1111-1111-111111111111'
        const http = createHttpMock({
            get: (url, config) => {
                if (url.endsWith('/cli/peers/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'A' } }] }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'A' } } }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 5 })
                    return { status: 200, data: { messages: [], page: {} } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await inspectPeer({
            sessionIdPrefix: 'aaaaaaaa',
            messageLimit: 5,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
    })

    it('clamps messageLimit to 1..100', async () => {
        const sessionId = 'bbbbbbbb-3333-3333-3333-333333333333'
        const http = createHttpMock({
            get: (url, config) => {
                if (url.endsWith('/cli/peers/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'C' } }] }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'C' } } }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 100 })
                    return { status: 200, data: { messages: [], page: {} } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 999,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
    })

    it('accepts a pasted Copy-reference citation as sessionIdPrefix', async () => {
        const sessionId = '7ee03698-0fe7-4f76-b8a8-d84f4eddbf5c'
        const http = createHttpMock({
            get: async (url) => {
                if (url.endsWith('/cli/peers/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [
                                {
                                    id: sessionId,
                                    active: true,
                                    thinking: false,
                                    updatedAt: 1,
                                    metadata: { name: 'Coding', flavor: 'codex' }
                                }
                            ]
                        }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: true,
                                thinking: false,
                                updatedAt: 1,
                                metadata: { name: 'Coding', flavor: 'codex' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [], page: { hasMore: false } }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: `See session "Coding" (/sessions/${sessionId}) for context`,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.sessionId).toBe(sessionId)
        expect(result.name).toBe('Coding')
    })

    it('maps 403 access denial on peer detail to auth_failed', async () => {
        const sessionId = 'cccccccc-3333-3333-3333-333333333333'
        const http = createHttpMock({
            get: (url) => {
                if (url.endsWith('/cli/peers/sessions')) {
                    return { status: 200, data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'Secret' } }] } }
                }
                if (url.endsWith(`/cli/peers/sessions/${sessionId}`)) {
                    return { status: 403, data: { error: 'Session access denied' } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(inspectPeer({
            sessionIdPrefix: sessionId,
            callerSessionId: 'lee-sess',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'auth_failed' } satisfies Partial<PingPeerError>)
    })
})

describe('formatInspectPeerReport', () => {
    it('includes session id and message snippets for agent consumption', () => {
        const report = formatInspectPeerReport({
            sessionId: '7d55ed21-8a9f-4309-b4f8-30069df36b4b',
            name: 'hub runner version governance',
            active: true,
            thinking: false,
            flavor: 'cursor',
            path: '/tmp/x',
            lifecycleState: null,
            updatedAt: 1_700_000_000_000,
            messages: [
                { id: '1', role: 'user', text: 'hello', createdAt: 1 },
                { id: '2', role: 'agent', text: 'world', createdAt: 2 }
            ]
        })
        expect(report).toContain('7d55ed21-8a9f-4309-b4f8-30069df36b4b')
        expect(report).toContain('hub runner version governance')
        expect(report).toContain('[user] hello')
        expect(report).toContain('[agent] world')
        expect(report).toContain('/sessions/7d55ed21-8a9f-4309-b4f8-30069df36b4b')
    })
})
