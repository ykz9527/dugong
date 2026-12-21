import { describe, expect, it } from 'bun:test'
import type { Server } from 'socket.io'
import { Store, type StoredMessage, type StoredScratchlistEntry } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine, type Session } from './syncEngine'
import {
    buildHandoffSessionTitle,
    buildSessionHandoffPrompt,
    formatStoredMessageForHandoff
} from './sessionHandoff'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-src',
        seq: 1,
        namespace: 'default',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_005_000,
        active: false,
        activeAt: 1_700_000_005_000,
        metadata: {
            path: '/workspace/demo-app',
            host: 'build-box',
            machineId: 'machine-1',
            flavor: 'codex',
            name: 'Fix pagination bug',
            worktree: {
                basePath: '/workspace/demo-app',
                branch: 'feat/pagination',
                name: 'pagination'
            }
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        todos: [],
        permissionMode: 'auto',
        model: 'gpt-5-codex',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

function makeStoredMessage(
    seq: number,
    content: unknown,
    opts?: { invokedAt?: number | null; createdAt?: number }
): StoredMessage {
    const createdAt = opts?.createdAt ?? 1_700_000_000_000 + seq * 1_000
    return {
        id: `msg-${seq}`,
        sessionId: 'session-src',
        seq,
        localId: `local-${seq}`,
        content,
        createdAt,
        invokedAt: opts?.invokedAt === undefined ? createdAt : opts.invokedAt,
        scheduledAt: null
    }
}

function createFakeIo(attachedSessionIds: Set<string>): Server {
    const rooms = new Map<string, Set<string>>()
    for (const id of attachedSessionIds) {
        rooms.set(`session:${id}`, new Set(['sock-1']))
    }
    const cliNamespace = {
        adapter: { rooms },
        to: () => ({ emit: () => {} })
    }
    return {
        of: () => cliNamespace
    } as unknown as Server
}

describe('buildHandoffSessionTitle', () => {
    it('appends the target agent label to the source title', () => {
        expect(buildHandoffSessionTitle('Fix pagination bug', 'claude')).toBe('Fix pagination bug → Claude')
        expect(buildHandoffSessionTitle('Fix pagination bug', 'agy')).toBe('Fix pagination bug → Antigravity')
    })

    it('replaces a previous handoff arrow suffix instead of stacking arrows', () => {
        expect(buildHandoffSessionTitle('Fix pagination bug → Codex', 'claude')).toBe('Fix pagination bug → Claude')
    })
})

describe('formatStoredMessageForHandoff and buildSessionHandoffPrompt', () => {
    it('formats cross-flavor turns, strips noisy events, deduplicates streams, and includes scratchlist', () => {
        const messages: StoredMessage[] = [
            makeStoredMessage(1, {
                role: 'user',
                content: {
                    type: 'text',
                    text: 'Investigate flaky pagination test',
                    attachments: [{
                        id: 'att-1',
                        filename: 'trace.log',
                        mimeType: 'text/plain',
                        size: 512,
                        path: '/tmp/uploads/trace.log'
                    }]
                }
            }),
            makeStoredMessage(2, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'tool-call', callId: 'c1', name: 'Bash', input: { command: 'bun test pagination' } }
                }
            }),
            makeStoredMessage(3, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'tool-call-result', callId: 'c1', output: '1 failed: expected page 2', is_error: true }
                }
            }),
            makeStoredMessage(4, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'token_count', info: { inputTokens: 100, outputTokens: 20 } }
                }
            }),
            makeStoredMessage(5, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'message',
                        id: 'stream-1',
                        message: 'Initial partial text'
                    }
                }
            }),
            makeStoredMessage(6, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'message',
                        id: 'stream-1',
                        message: 'Root cause is off-by-one cursor.\nAGENT_NOTIFY_SUMMARY {"status":"done","summary":"found"}'
                    }
                }
            }),
            makeStoredMessage(7, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [
                                { type: 'text', text: 'Verified fix in cursor helper.' },
                                { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'src/cursor.ts' } }
                            ]
                        }
                    }
                }
            }),
            makeStoredMessage(8, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'agy_message', content: 'AGY planner note on edge cases.' }
                }
            }),
            // Un-invoked queued user message must be excluded.
            makeStoredMessage(9, {
                role: 'user',
                content: { type: 'text', text: 'Queued message not yet sent' }
            }, { invokedAt: null })
        ]

        const scratchlist: StoredScratchlistEntry[] = [
            {
                entryId: 'note-1',
                sessionId: 'session-src',
                text: 'Remember to keep API offset compatible',
                createdAt: 1_700_000_002_000,
                updatedAt: 1_700_000_002_000,
                attachments: []
            }
        ]

        const built = buildSessionHandoffPrompt({
            session: makeSession(),
            messages,
            scratchlist,
            targetAgent: 'claude',
            directory: '/workspace/demo-app',
            instruction: 'Implement the cursor fix and add a regression test.'
        })

        expect(built.truncated).toBe(false)
        expect(built.title).toBe('Fix pagination bug → Claude')
        expect(built.includedMessages).toBe(6)
        expect(built.totalMessages).toBe(6)
        expect(built.prompt).toContain('Investigate flaky pagination test')
        expect(built.prompt).toContain('Attachment: trace.log (text/plain, path: /tmp/uploads/trace.log)')
        expect(built.prompt).toContain('- Tool: Bash')
        expect(built.prompt).toContain('- Tool error: 1 failed: expected page 2')
        expect(built.prompt).toContain('Root cause is off-by-one cursor.')
        expect(built.prompt).not.toContain('Initial partial text')
        expect(built.prompt).not.toContain('AGENT_NOTIFY_SUMMARY')
        expect(built.prompt).toContain('Verified fix in cursor helper.')
        expect(built.prompt).toContain('AGY planner note on edge cases.')
        expect(built.prompt).not.toContain('Queued message not yet sent')
        expect(built.prompt).toContain('Remember to keep API offset compatible')
        expect(built.prompt).toContain('Implement the cursor fix and add a regression test.')
        expect(built.prompt).toContain('Git branch: `feat/pagination`')
    })

    it('omits tool calls and scratchlist when disabled', () => {
        const toolMsg = makeStoredMessage(1, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'tool-call', callId: 'c1', name: 'Bash', input: { command: 'ls' } }
            }
        })
        expect(formatStoredMessageForHandoff(toolMsg, { includeToolSummary: false })).toBeNull()

        const built = buildSessionHandoffPrompt({
            session: makeSession(),
            messages: [
                makeStoredMessage(1, { role: 'user', content: { type: 'text', text: 'Hello' } }),
                toolMsg
            ],
            scratchlist: [{
                entryId: 'n1',
                sessionId: 'session-src',
                text: 'Private draft note',
                createdAt: 1,
                updatedAt: 1,
                attachments: []
            }],
            targetAgent: 'agy',
            directory: '/workspace/demo-app',
            includeToolSummary: false,
            includeScratchlist: false
        })

        expect(built.prompt).not.toContain('Tool: Bash')
        expect(built.prompt).not.toContain('Private draft note')
        expect(built.includedMessages).toBe(1)
    })

    it('preserves opening user message and recent tail when transcript exceeds budget', () => {
        const messages: StoredMessage[] = [
            makeStoredMessage(1, { role: 'user', content: { type: 'text', text: 'ORIGINAL_GOAL_PROMPT' } })
        ]
        for (let i = 2; i <= 25; i += 1) {
            messages.push(makeStoredMessage(i, {
                role: i % 2 === 0 ? 'agent' : 'user',
                content: i % 2 === 0
                    ? { type: 'codex', data: { type: 'message', message: `TURN_${i} ${'x'.repeat(400)}` } }
                    : { type: 'text', text: `TURN_${i} ${'y'.repeat(400)}` }
            }))
        }

        const built = buildSessionHandoffPrompt({
            session: makeSession(),
            messages,
            targetAgent: 'claude',
            directory: '/workspace/demo-app',
            maxTranscriptChars: 4_000
        })

        expect(built.truncated).toBe(true)
        expect(built.totalMessages).toBe(25)
        expect(built.includedMessages).toBeLessThan(25)
        expect(built.prompt).toContain('ORIGINAL_GOAL_PROMPT')
        expect(built.prompt).toContain('TURN_25')
        expect(built.prompt).toContain('earlier message')
    })
})

describe('SyncEngine.handoffSession', () => {
    it('exports an inactive session, spawns the target agent, invokes onSessionReady before delivering the prompt', async () => {
        const store = new Store(':memory:')
        const attached = new Set<string>(['session-new'])
        const engine = new SyncEngine(store, createFakeIo(attached), new RpcRegistry(), { broadcast() {} } as never)

        try {
            engine.getOrCreateMachine('machine-1', { host: 'build-box', platform: 'linux', happyCliVersion: '0.30.0' }, null, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            const source = engine.getOrCreateSession(
                'tag-src',
                {
                    path: '/workspace/demo-app',
                    host: 'build-box',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    name: 'Refactor cache'
                },
                null,
                'default',
                'gpt-5-codex',
                undefined,
                undefined,
                'session-src'
            )
            store.messages.addMessage(source.id, {
                role: 'user',
                content: { type: 'text', text: 'Please refactor the LRU cache' }
            })
            store.messages.addMessage(source.id, {
                role: 'agent',
                content: { type: 'codex', data: { type: 'message', message: 'Mapped out cache call sites.' } }
            })

            const callOrder: string[] = []
            const spawnArgs: unknown[][] = []
            ;(engine as unknown as { spawnSession: (...args: unknown[]) => Promise<{ type: 'success'; sessionId: string }> }).spawnSession = async (...args: unknown[]) => {
                spawnArgs.push(args)
                callOrder.push('spawn')
                engine.getOrCreateSession(
                    'tag-new',
                    {
                        path: '/workspace/demo-app',
                        host: 'build-box',
                        machineId: 'machine-1',
                        flavor: 'claude'
                    },
                    null,
                    'default',
                    'opus',
                    undefined,
                    undefined,
                    'session-new'
                )
                return { type: 'success', sessionId: 'session-new' }
            }

            const result = await engine.handoffSession(
                source.id,
                'default',
                {
                    agent: 'claude',
                    model: 'opus',
                    permissionMode: 'acceptEdits',
                    instruction: 'Finish migrating cache callers.'
                },
                {
                    attachTimeoutMs: 50,
                    onSessionReady: (info) => {
                        callOrder.push(`ready:${info.sessionId}:${info.title}`)
                        // Ensure message has NOT been inserted yet when onSessionReady runs.
                        expect(store.messages.getAllMessages(info.sessionId)).toHaveLength(0)
                    }
                }
            )

            expect(result).toEqual({
                type: 'success',
                sessionId: 'session-new',
                title: 'Refactor cache → Claude',
                includedMessages: 2,
                totalMessages: 2,
                truncated: false,
                permissionMode: 'acceptEdits'
            })
            expect(callOrder).toEqual(['spawn', 'ready:session-new:Refactor cache → Claude'])
            expect(spawnArgs[0]?.slice(0, 4)).toEqual(['machine-1', '/workspace/demo-app', 'claude', 'opus'])

            const newSession = engine.getSession('session-new')
            expect(newSession?.metadata?.name).toBe('Refactor cache → Claude')

            const delivered = store.messages.getAllMessages('session-new')
            expect(delivered).toHaveLength(1)
            const deliveredText = (delivered[0]!.content as { content?: { text?: string } }).content?.text ?? ''
            expect(deliveredText).toContain('Please refactor the LRU cache')
            expect(deliveredText).toContain('Mapped out cache call sites.')
            expect(deliveredText).toContain('Finish migrating cache callers.')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('rejects assistant sessions, non-creatable flavors, invalid permission modes, and offline machines', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, createFakeIo(new Set()), new RpcRegistry(), { broadcast() {} } as never)

        try {
            engine.getOrCreateSession(
                'tag-asst',
                { path: '/workspace/demo-app', host: 'build-box', machineId: 'machine-1', flavor: 'claude', role: 'assistant' },
                null,
                'default',
                undefined,
                undefined,
                undefined,
                'session-asst'
            )
            const asstRes = await engine.handoffSession('session-asst', 'default', { agent: 'codex' })
            expect(asstRes).toMatchObject({ type: 'error', code: 'unsupported_session' })

            engine.getOrCreateSession(
                'tag-reg',
                { path: '/workspace/demo-app', host: 'build-box', machineId: 'machine-1', flavor: 'codex' },
                null,
                'default',
                undefined,
                undefined,
                undefined,
                'session-reg'
            )
            const geminiRes = await engine.handoffSession('session-reg', 'default', { agent: 'gemini' })
            expect(geminiRes).toMatchObject({ type: 'error', code: 'invalid_agent' })

            const badModeRes = await engine.handoffSession('session-reg', 'default', {
                agent: 'claude',
                permissionMode: 'always-proceed'
            })
            expect(badModeRes).toMatchObject({ type: 'error', code: 'invalid_permission_mode' })

            const offlineRes = await engine.handoffSession('session-reg', 'default', { agent: 'agy' })
            expect(offlineRes).toMatchObject({ type: 'error', code: 'no_machine_online' })

            const deniedRes = await engine.handoffSession('session-reg', 'other-ns', { agent: 'agy' })
            expect(deniedRes).toMatchObject({ type: 'error', code: 'access_denied' })
        } finally {
            engine.stop()
            store.close()
        }
    })
})
