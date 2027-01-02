import { afterEach, describe, expect, it, jest } from 'bun:test'
import type { UsageLimitContinueState } from '@hapi/protocol/types'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import {
    extractUsageLimitReset,
    UsageLimitContinueController
} from './usageLimitContinue'

type SessionSnapshot = {
    id: string
    active: boolean
    thinking: boolean
    archived: boolean
}

const DAY_MS = 24 * 60 * 60 * 1000

function assistantPipeLimitMessage(resetValue: number | string, rateLimitType?: string): unknown {
    const suffix = rateLimitType ? `|${rateLimitType}` : ''
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                isSidechain: false,
                message: {
                    role: 'assistant',
                    content: [
                        {
                            type: 'text',
                            text: `Claude AI usage limit reached|${resetValue}${suffix}`
                        }
                    ]
                }
            }
        }
    }
}

function makeFakeIo() {
    const cliEmitted: Array<{ room: string; event: string; payload: unknown }> = []
    const io = {
        of: () => ({
            adapter: { rooms: new Map<string, Set<string>>() },
            to: (room: string) => ({
                emit: (event: string, payload: unknown) => {
                    cliEmitted.push({ room, event, payload })
                }
            })
        })
    }
    return { io: io as never, cliEmitted }
}

describe('extractUsageLimitReset', () => {
    it('parses canonical pipe-delimited limit notices in unix seconds and milliseconds', () => {
        const resetsSec = 1_770_000_300
        expect(extractUsageLimitReset(assistantPipeLimitMessage(resetsSec, 'five_hour'))).toEqual({
            resetsAtMs: resetsSec * 1000,
            rateLimitType: 'five_hour'
        })

        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'message',
                    message: `Claude AI usage limit reached|${resetsSec * 1000}`
                }
            }
        })).toEqual({
            resetsAtMs: resetsSec * 1000,
            rateLimitType: null
        })
    })

    it('parses structured rate_limit_event and event limit-reached notices while ignoring warnings', () => {
        const resetsAtMs = 1_770_000_900_000
        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'rate_limit_event',
                    rate_limit_info: {
                        status: 'rejected',
                        resetsAt: 1_770_000_900,
                        rateLimitType: 'seven_day'
                    }
                }
            }
        })).toEqual({
            resetsAtMs,
            rateLimitType: 'seven_day'
        })

        // Warning-only rate_limit_event must NOT trigger auto-continue.
        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'rate_limit_event',
                    rate_limit_info: {
                        status: 'allowed_warning',
                        resetsAt: 1_770_000_900,
                        rateLimitType: 'five_hour'
                    }
                }
            }
        })).toBeNull()

        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'event',
                data: {
                    type: 'limit-reached',
                    endsAt: resetsAtMs,
                    limitType: 'five_hour'
                }
            }
        })).toEqual({
            resetsAtMs,
            rateLimitType: 'five_hour'
        })

        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'error',
                    message: 'Usage limit reached. resetsAt=2026-02-02T01:35:00Z rateLimitType=five_hour'
                }
            }
        })).toEqual({
            resetsAtMs: Date.parse('2026-02-02T01:35:00Z'),
            rateLimitType: 'five_hour'
        })
    })

    it('ignores user-authored messages, sidechain output, and ambiguous prose', () => {
        expect(extractUsageLimitReset({
            role: 'user',
            content: {
                type: 'text',
                text: 'Claude AI usage limit reached|1770000300|five_hour'
            }
        })).toBeNull()

        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    isSidechain: true,
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'Claude AI usage limit reached|1770000300|five_hour' }]
                    }
                }
            }
        })).toBeNull()

        expect(extractUsageLimitReset({
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'message',
                    message: 'Usage limit reached, resets 3pm'
                }
            }
        })).toBeNull()
    })
})

describe('UsageLimitContinueController', () => {
    afterEach(() => {
        jest.useRealTimers()
    })

    function setupFakeClock(startMs: number): {
        now: () => number
        advance: (ms: number) => void
    } {
        let currentMs = startMs
        jest.useFakeTimers()
        jest.setSystemTime(currentMs)
        return {
            now: () => currentMs,
            advance: (ms: number) => {
                currentMs += ms
                jest.setSystemTime(currentMs)
                jest.advanceTimersByTime(ms)
            }
        }
    }

    it('schedules a one-shot timer and sends continue prompt precisely at resetsAt', () => {
        const baseNow = 1_770_000_000_000
        const clock = setupFakeClock(baseNow)

        const resetsAtSec = Math.floor((baseNow + 300_000) / 1000)
        const resetsAtMs = resetsAtSec * 1000
        const session: SessionSnapshot = {
            id: 'sess-1',
            active: true,
            thinking: true,
            archived: false
        }
        const sent: Array<{ sessionId: string; text: string; resetsAtMs: number }> = []
        const states: Array<UsageLimitContinueState | null> = []

        const controller = new UsageLimitContinueController({
            getSession: (id) => (id === session.id ? session : null),
            sendContinueMessage: (sessionId, text, meta) => {
                sent.push({ sessionId, text, resetsAtMs: meta.resetsAtMs })
            },
            onStateChange: (_id, state) => {
                states.push(state)
            },
            now: clock.now
        })

        // Observed while turn is still winding down (thinking = true).
        const scheduled = controller.observeMessage(session.id, {
            id: 'msg-cut-1',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })
        expect(scheduled).toEqual({ resetsAt: resetsAtMs, rateLimitType: 'five_hour' })
        expect(controller.getPendingCount()).toBe(1)
        expect(states).toEqual([{ resetsAt: resetsAtMs, rateLimitType: 'five_hour' }])

        // Turn finishes before quota reset.
        session.thinking = false

        clock.advance(299_999)
        expect(sent).toHaveLength(0)

        clock.advance(1)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({
            sessionId: 'sess-1',
            resetsAtMs
        })
        expect(sent[0]?.text).toContain('check whether the interrupted step already completed')
        expect(sent[0]?.text).toContain('do not repeat')
        expect(controller.getState(session.id)).toBeNull()
        expect(controller.getPendingCount()).toBe(0)
        expect(states).toEqual([
            { resetsAt: resetsAtMs, rateLimitType: 'five_hour' },
            null
        ])

        controller.dispose()
    })

    it('deduplicates repeated observations of the same cutoff and fires at most once', () => {
        const baseNow = 1_770_000_000_000
        const clock = setupFakeClock(baseNow)

        const resetsAtSec = Math.floor((baseNow + 60_000) / 1000)
        const session: SessionSnapshot = {
            id: 'sess-dedupe',
            active: true,
            thinking: false,
            archived: false
        }
        let sendCount = 0
        const controller = new UsageLimitContinueController({
            getSession: () => session,
            sendContinueMessage: () => {
                sendCount += 1
            },
            now: clock.now
        })

        // Same cut message twice + sibling structured rate_limit_event with same resetsAt.
        controller.observeMessage(session.id, {
            id: 'cut-1',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })
        controller.observeMessage(session.id, {
            id: 'cut-1',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })
        controller.observeMessage(session.id, {
            id: 'cut-1-event',
            content: {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'rate_limit_event',
                        rate_limit_info: { status: 'rejected', resetsAt: resetsAtSec, rateLimitType: 'five_hour' }
                    }
                }
            }
        })
        expect(controller.getPendingCount()).toBe(1)

        clock.advance(60_000)
        expect(sendCount).toBe(1)

        // Replaying the same cut after firing must NOT re-arm or fire again.
        expect(controller.observeMessage(session.id, {
            id: 'cut-1',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })).toBeNull()
        expect(controller.observeMessage(session.id, {
            id: 'cut-1-event',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })).toBeNull()
        clock.advance(60_000)
        expect(sendCount).toBe(1)

        controller.dispose()
    })

    it('rejects stale resets older than 24 hours', () => {
        const baseNow = 1_770_100_000_000
        const clock = setupFakeClock(baseNow)

        const staleResetSec = Math.floor((baseNow - DAY_MS - 1_000) / 1000)
        let sendCount = 0
        const controller = new UsageLimitContinueController({
            getSession: () => ({ id: 'sess-stale', active: true, thinking: false, archived: false }),
            sendContinueMessage: () => {
                sendCount += 1
            },
            now: clock.now
        })

        const scheduled = controller.observeMessage('sess-stale', {
            id: 'cut-stale',
            content: assistantPipeLimitMessage(staleResetSec, 'five_hour')
        })
        expect(scheduled).toBeNull()
        expect(controller.getPendingCount()).toBe(0)

        clock.advance(10_000)
        expect(sendCount).toBe(0)
        controller.dispose()
    })

    it('skips firing if session is running, inactive, or archived at due time', () => {
        const baseNow = 1_770_000_000_000
        const clock = setupFakeClock(baseNow)

        const cases: Array<{ name: string; mutate: (s: SessionSnapshot) => void }> = [
            { name: 'thinking', mutate: (s) => { s.thinking = true } },
            { name: 'inactive', mutate: (s) => { s.active = false } },
            { name: 'archived', mutate: (s) => { s.archived = true } }
        ]

        for (const testCase of cases) {
            const session: SessionSnapshot = {
                id: `sess-${testCase.name}`,
                active: true,
                thinking: false,
                archived: false
            }
            let sendCount = 0
            const controller = new UsageLimitContinueController({
                getSession: () => session,
                sendContinueMessage: () => {
                    sendCount += 1
                },
                now: clock.now
            })

            const targetSec = Math.floor((clock.now() + 30_000) / 1000)
            controller.observeMessage(session.id, {
                id: `cut-${testCase.name}`,
                content: assistantPipeLimitMessage(targetSec)
            })
            testCase.mutate(session)
            clock.advance(30_000)

            expect(sendCount).toBe(0)
            expect(controller.getState(session.id)).toBeNull()
            expect(controller.getPendingCount()).toBe(0)
            controller.dispose()
        }
    })

    it('cancels immediately and records cancel mark to block re-registration of the same cutoff', () => {
        const baseNow = 1_770_000_000_000
        const clock = setupFakeClock(baseNow)
        const resetsAtSec = Math.floor((baseNow + 60_000) / 1000)

        let sendCount = 0
        const controller = new UsageLimitContinueController({
            getSession: () => ({ id: 'sess-cancel', active: true, thinking: false, archived: false }),
            sendContinueMessage: () => {
                sendCount += 1
            },
            now: clock.now
        })

        controller.observeMessage('sess-cancel', {
            id: 'cut-cancel',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })
        expect(controller.cancelForSession('sess-cancel')).toBe(true)
        expect(controller.cancelForSession('sess-cancel')).toBe(false)
        expect(controller.getState('sess-cancel')).toBeNull()
        expect(controller.getPendingCount()).toBe(0)

        // Re-observing the cancelled cutoff must be refused.
        expect(controller.observeMessage('sess-cancel', {
            id: 'cut-cancel',
            content: assistantPipeLimitMessage(resetsAtSec, 'five_hour')
        })).toBeNull()

        clock.advance(120_000)
        expect(sendCount).toBe(0)
        controller.dispose()
    })

    it('clears all timers with zero leaks on dispose', () => {
        const baseNow = 1_770_000_000_000
        const clock = setupFakeClock(baseNow)
        const resetsAtSec = Math.floor((baseNow + 120_000) / 1000)

        let sendCount = 0
        const controller = new UsageLimitContinueController({
            getSession: (id) => ({ id, active: true, thinking: false, archived: false }),
            sendContinueMessage: () => {
                sendCount += 1
            },
            now: clock.now
        })

        controller.observeMessage('sess-a', { id: 'cut-a', content: assistantPipeLimitMessage(resetsAtSec) })
        controller.observeMessage('sess-b', { id: 'cut-b', content: assistantPipeLimitMessage(resetsAtSec + 10) })
        expect(controller.getPendingCount()).toBe(2)
        expect(jest.getTimerCount()).toBe(2)

        controller.dispose()
        expect(controller.getPendingCount()).toBe(0)
        expect(jest.getTimerCount()).toBe(0)

        clock.advance(300_000)
        expect(sendCount).toBe(0)
    })
})

describe('SyncEngine usage-limit auto-continue integration', () => {
    afterEach(() => {
        jest.useRealTimers()
    })

    function makeEngine() {
        const store = new Store(':memory:')
        const { io, cliEmitted } = makeFakeIo()
        const broadcastEvents: unknown[] = []
        const engine = new SyncEngine(
            store,
            io,
            new RpcRegistry(),
            { broadcast: (event: unknown) => { broadcastEvents.push(event) } } as never
        )
        return { store, engine, cliEmitted, broadcastEvents }
    }

    it('cancels scheduled auto-continue on user send, abort, archive, and delete', async () => {
        jest.useFakeTimers()
        const baseNow = 1_770_000_000_000
        jest.setSystemTime(baseNow)
        const resetsAtSec = Math.floor((baseNow + 60_000) / 1000)

        const { store, engine, cliEmitted } = makeEngine()
        try {
            const session = engine.getOrCreateSession('limit-cancel-sync', { path: '/workspace/demo', host: 'h' }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: baseNow, thinking: false })

            const triggerCutoff = (cutId: string) => {
                engine.handleRealtimeEvent({
                    type: 'message-received',
                    sessionId: session.id,
                    message: {
                        id: cutId,
                        seq: 1,
                        localId: null,
                        content: assistantPipeLimitMessage(resetsAtSec, 'five_hour'),
                        createdAt: baseNow,
                        invokedAt: baseNow
                    }
                })
            }

            // 1. User sends a new message -> cancels pending auto-continue.
            triggerCutoff('cut-user-send')
            expect(engine.getUsageLimitContinueState(session.id)).toEqual({
                resetsAt: resetsAtSec * 1000,
                rateLimitType: 'five_hour'
            })
            await engine.sendMessage(session.id, { text: 'manual follow up', localId: 'u-1', sentFrom: 'webapp' })
            expect(engine.getUsageLimitContinueState(session.id)).toBeNull()

            // 2. Abort turn -> cancels pending auto-continue.
            triggerCutoff('cut-abort')
            expect(engine.getUsageLimitContinueState(session.id)).not.toBeNull()
            ;(engine as unknown as { rpcGateway: { abortSession: () => Promise<void> } }).rpcGateway.abortSession = async () => {}
            await engine.abortSession(session.id)
            expect(engine.getUsageLimitContinueState(session.id)).toBeNull()

            // 3. Archive session -> cancels pending auto-continue.
            triggerCutoff('cut-archive')
            expect(engine.getUsageLimitContinueState(session.id)).not.toBeNull()
            ;(engine as unknown as { rpcGateway: { killSession: () => Promise<void> } }).rpcGateway.killSession = async () => {}
            await engine.archiveSession(session.id)
            expect(engine.getUsageLimitContinueState(session.id)).toBeNull()

            // 4. Delete session -> cancels pending auto-continue.
            const session2 = engine.getOrCreateSession('limit-delete-sync', { path: '/workspace/demo', host: 'h' }, null, 'default')
            engine.handleSessionAlive({ sid: session2.id, time: baseNow, thinking: false })
            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session2.id,
                message: {
                    id: 'cut-delete',
                    seq: 1,
                    localId: null,
                    content: assistantPipeLimitMessage(resetsAtSec, 'five_hour'),
                    createdAt: baseNow,
                    invokedAt: baseNow
                }
            })
            expect(engine.getUsageLimitContinueState(session2.id)).not.toBeNull()
            engine.handleSessionEnd({ sid: session2.id, time: baseNow })
            await engine.deleteSession(session2.id)
            expect(engine.getUsageLimitContinueState(session2.id)).toBeNull()

            const beforeAdvanceCount = cliEmitted.length
            jest.advanceTimersByTime(120_000)
            expect(cliEmitted.length).toBe(beforeAdvanceCount)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('immediately hot-swaps a Codex session to a healthy backup account without waiting for resetsAt', async () => {
        const baseNow = Date.now()
        const resetsAtSec = Math.floor((baseNow + 300_000) / 1000)
        const { store, engine, cliEmitted } = makeEngine()
        try {
            const machine = engine.getOrCreateMachine('machine-hs-1', { host: 'host-1' }, null, 'default')
            engine.handleMachineAlive({ machineId: machine.id, time: baseNow })

            const session = engine.getOrCreateSession(
                'codex-hotswap-ok',
                {
                    path: '/workspace/demo',
                    host: 'host-1',
                    machineId: machine.id,
                    flavor: 'codex',
                    codexSessionId: 'thread-hs-1',
                    startedBy: 'runner',
                    managedAccountId: 'acct-1'
                },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: baseNow, thinking: false })

            const probeCalls: Array<{ machineId: string; request: unknown }> = []
            const spawnCalls: Array<{ machineId: string; extra: unknown; resumeSessionId: string | undefined }> = []
            let killHibernateCount = 0

            const gateway = (engine as unknown as {
                rpcGateway: {
                    probeAccountHotSwap: (machineId: string, request: unknown) => Promise<unknown>
                    killSession: (sessionId: string, req?: { hibernate?: boolean }) => Promise<void>
                    spawnSession: (...args: unknown[]) => Promise<{ type: 'success'; sessionId: string }>
                }
            }).rpcGateway

            gateway.probeAccountHotSwap = async (machineId, request) => {
                probeCalls.push({ machineId, request })
                return {
                    canHotSwap: true,
                    targetAccountId: 'acct-2',
                    autoHotSwap: true,
                    allCoolingDown: false,
                    earliestResetAtMs: null
                }
            }
            gateway.killSession = async (sessionId, req) => {
                if (req?.hibernate) killHibernateCount += 1
                engine.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'hibernated' })
            }
            gateway.spawnSession = async (
                machineId,
                _dir,
                _agent,
                _model,
                _mre,
                _yolo,
                _st,
                _wn,
                resumeSessionId,
                _effort,
                _pm,
                _tier,
                existingSessionId,
                _cm,
                _cam,
                _sm,
                _fork,
                extra
            ) => {
                spawnCalls.push({
                    machineId: String(machineId),
                    resumeSessionId: typeof resumeSessionId === 'string' ? resumeSessionId : undefined,
                    extra
                })
                const sid = String(existingSessionId)
                engine.handleSessionAlive({ sid, time: Date.now(), thinking: false })
                return { type: 'success', sessionId: sid }
            }

            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: 'cut-hs-1',
                    seq: 1,
                    localId: null,
                    content: {
                        role: 'agent',
                        content: {
                            type: 'codex',
                            data: {
                                type: 'error',
                                message: `Usage limit reached. resetsAt=${resetsAtSec} rateLimitType=five_hour`
                            }
                        }
                    },
                    createdAt: baseNow,
                    invokedAt: baseNow
                }
            })

            // Let async hot-swap flow settle.
            await new Promise((resolve) => setTimeout(resolve, 25))

            expect(probeCalls).toHaveLength(1)
            expect(probeCalls[0]).toEqual({
                machineId: machine.id,
                request: {
                    provider: 'codex',
                    currentAccountId: 'acct-1',
                    excludeAccountIds: ['acct-1'],
                    resetsAtMs: resetsAtSec * 1000,
                    reason: 'five_hour'
                }
            })
            expect(killHibernateCount).toBe(1)
            expect(spawnCalls).toHaveLength(1)
            expect(spawnCalls[0]).toEqual({
                machineId: machine.id,
                resumeSessionId: 'thread-hs-1',
                extra: {
                    accountId: 'acct-2',
                    excludeAccountId: 'acct-1',
                    hotSwapAccount: true
                }
            })
            // M1 scheduled continue must be cleared once hot-swap succeeds.
            expect(engine.getUsageLimitContinueState(session.id)).toBeNull()
            // Continue instruction was delivered automatically to the swapped session.
            const continueEvent = cliEmitted.find((evt) => evt.event === 'update')
            expect(continueEvent).toBeDefined()
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('falls back seamlessly to M1 resetsAt timer when no healthy backup account is available', async () => {
        const baseNow = Date.now()
        jest.useFakeTimers()
        jest.setSystemTime(baseNow)
        const resetsAtSec = Math.floor((baseNow + 20_000) / 1000)
        const { store, engine, cliEmitted } = makeEngine()
        try {
            const machine = engine.getOrCreateMachine('machine-hs-fallback', { host: 'host-2' }, null, 'default')
            engine.handleMachineAlive({ machineId: machine.id, time: baseNow })

            const session = engine.getOrCreateSession(
                'claude-hotswap-fallback',
                {
                    path: '/workspace/demo',
                    host: 'host-2',
                    machineId: machine.id,
                    flavor: 'claude',
                    claudeSessionId: 'claude-native-1',
                    startedBy: 'runner',
                    managedAccountId: 'claude-1'
                },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: baseNow, thinking: false })

            let killCount = 0
            let probeCount = 0
            const gateway = (engine as unknown as {
                rpcGateway: {
                    probeAccountHotSwap: () => Promise<unknown>
                    killSession: () => Promise<void>
                }
            }).rpcGateway
            gateway.probeAccountHotSwap = async () => {
                probeCount += 1
                return {
                    canHotSwap: false,
                    targetAccountId: null,
                    autoHotSwap: true,
                    allCoolingDown: true,
                    earliestResetAtMs: resetsAtSec * 1000
                }
            }
            gateway.killSession = async () => {
                killCount += 1
            }

            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: 'cut-fallback-1',
                    seq: 1,
                    localId: null,
                    content: assistantPipeLimitMessage(resetsAtSec, 'five_hour'),
                    createdAt: baseNow,
                    invokedAt: baseNow
                }
            })

            await Promise.resolve()
            await Promise.resolve()

            expect(probeCount).toBe(1)
            expect(killCount).toBe(0)
            // M1 timer stays armed.
            expect(engine.getUsageLimitContinueState(session.id)).toEqual({
                resetsAt: resetsAtSec * 1000,
                rateLimitType: 'five_hour'
            })

            const beforeDue = cliEmitted.length
            jest.advanceTimersByTime(20_000)
            for (let i = 0; i < 10; i += 1) {
                await Promise.resolve()
            }
            expect(engine.getUsageLimitContinueState(session.id)).toBeNull()
            expect(cliEmitted.length).toBeGreaterThan(beforeDue)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('guards against infinite hot-swap loops within the same round and falls back to M1 timer', async () => {
        jest.useFakeTimers()
        const baseNow = 1_770_000_000_000
        let currentMs = baseNow
        jest.setSystemTime(currentMs)

        let activeAccount = 'acct-1'
        const swapCalls: Array<{ cutId: string; triedAccountIds: readonly string[]; attemptNumber: number }> = []
        const m1Continues: string[] = []

        const controller = new UsageLimitContinueController({
            getSession: (id) => ({ id, active: true, thinking: false, archived: false }),
            sendContinueMessage: (_id, _text, meta) => {
                m1Continues.push(meta.cutId)
            },
            getSessionAccountId: () => activeAccount,
            maxHotSwapsPerRound: 2,
            tryHotSwap: async (_id, ctx) => {
                swapCalls.push({
                    cutId: ctx.cutId,
                    triedAccountIds: [...ctx.triedAccountIds],
                    attemptNumber: ctx.attemptNumber
                })
                activeAccount = ctx.attemptNumber === 1 ? 'acct-2' : 'acct-3'
                return { outcome: 'swapped', targetAccountId: activeAccount }
            },
            now: () => currentMs
        })

        try {
            const r1 = Math.floor((currentMs + 60_000) / 1000)
            controller.observeMessage('sess-loop', { id: 'cut-1', content: assistantPipeLimitMessage(r1, 'five_hour') })
            await Promise.resolve()
            await Promise.resolve()

            const r2 = Math.floor((currentMs + 120_000) / 1000)
            controller.observeMessage('sess-loop', { id: 'cut-2', content: assistantPipeLimitMessage(r2, 'five_hour') })
            await Promise.resolve()
            await Promise.resolve()

            // 3rd consecutive limit in same round exceeds maxHotSwapsPerRound=2 -> must NOT call tryHotSwap again.
            const r3 = Math.floor((currentMs + 180_000) / 1000)
            controller.observeMessage('sess-loop', { id: 'cut-3', content: assistantPipeLimitMessage(r3, 'five_hour') })
            await Promise.resolve()
            await Promise.resolve()

            expect(swapCalls).toEqual([
                { cutId: 'cut-1', triedAccountIds: ['acct-1'], attemptNumber: 1 },
                { cutId: 'cut-2', triedAccountIds: ['acct-1', 'acct-2'], attemptNumber: 2 }
            ])
            expect(controller.getState('sess-loop')).toEqual({
                resetsAt: r3 * 1000,
                rateLimitType: 'five_hour'
            })

            currentMs += 180_000
            jest.setSystemTime(currentMs)
            jest.advanceTimersByTime(180_000)
            expect(m1Continues).toEqual(['cut-3'])
        } finally {
            controller.dispose()
        }
    })
})
