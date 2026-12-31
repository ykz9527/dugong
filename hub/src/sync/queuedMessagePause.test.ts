import { describe, expect, it } from 'bun:test'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { EventPublisher } from './eventPublisher'
import { MessageService } from './messageService'
import {
    isMessageAutoDispatchEligible,
    QueuedMessagePauseController
} from './queuedMessagePause'
import { SyncEngine } from './syncEngine'

function makeTrackingIo() {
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

function userTextContent(text: string): unknown {
    return {
        role: 'user',
        content: { type: 'text', text },
        meta: { sentFrom: 'webapp', deliveryMode: 'queue' }
    }
}

function claudeErrorResultMessage(text: string = 'Turn failed'): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'result',
                is_error: true,
                result: text
            }
        }
    }
}

describe('QueuedMessagePauseController failure detection & auto-dispatch guard', () => {
    it('pauses on terminal turn failures while ignoring transient retries and tool errors', () => {
        const failureCases: unknown[] = [
            claudeErrorResultMessage(),
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'system', subtype: 'api_error', retryAttempt: 3, maxRetries: 3 }
                }
            },
            {
                role: 'agent',
                content: { type: 'codex', data: { type: 'error', message: 'fatal stream error' } }
            },
            {
                role: 'agent',
                content: { type: 'event', data: { type: 'error', message: 'backend error' } }
            },
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        isSidechain: false,
                        message: {
                            role: 'assistant',
                            content: [{ type: 'text', text: 'Claude AI usage limit reached|1770000300|five_hour' }]
                        }
                    }
                }
            }
        ]

        for (const content of failureCases) {
            const controller = new QueuedMessagePauseController({
                hasDeliverableQueuedMessages: () => true
            })
            const state = controller.observeAgentMessage('sess-1', { seq: 5, content })
            expect(state?.reason).toBe('failed')
            expect(controller.isPaused('sess-1')).toBe(true)
        }

        // Retrying transient errors, normal results, tool results, sidechain, and user messages must NOT pause.
        const nonFailureCases: unknown[] = [
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'system', subtype: 'api_error', retryAttempt: 1, maxRetries: 3 }
                }
            },
            {
                role: 'agent',
                content: { type: 'codex', data: { type: 'error', message: 'temporary', will_retry: true } }
            },
            {
                role: 'agent',
                content: { type: 'output', data: { type: 'result', is_error: false } }
            },
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'exit 1' }] }
                    }
                }
            },
            userTextContent('Error: failed')
        ]

        for (const content of nonFailureCases) {
            const controller = new QueuedMessagePauseController({
                hasDeliverableQueuedMessages: () => true
            })
            expect(controller.observeAgentMessage('sess-1', { seq: 5, content })).toBeNull()
            expect(controller.isPaused('sess-1')).toBe(false)
        }
    })

    it('rejects indeterminate, dispatching, and already-invoked messages from auto-dispatch', () => {
        expect(isMessageAutoDispatchEligible({ invokedAt: null, deliveryState: undefined })).toBe(true)
        expect(isMessageAutoDispatchEligible({ invokedAt: null, deliveryState: 'queued' })).toBe(true)
        expect(isMessageAutoDispatchEligible({ invokedAt: null, deliveryState: 'indeterminate' })).toBe(false)
        expect(isMessageAutoDispatchEligible({ invokedAt: null, deliveryState: 'dispatching' })).toBe(false)
        expect(isMessageAutoDispatchEligible({ invokedAt: 1_770_000_000_000, deliveryState: undefined })).toBe(false)
    })
})

describe('QueuedMessagePauseController & SyncEngine queue pause lifecycle', () => {
    function makeEngine() {
        const store = new Store(':memory:')
        const { io, cliEmitted } = makeTrackingIo()
        const sseEvents: unknown[] = []
        const engine = new SyncEngine(
            store,
            io,
            new RpcRegistry(),
            { broadcast: (event: unknown) => { sseEvents.push(event) } } as never
        )
        return { store, engine, cliEmitted, sseEvents }
    }

    it('pauses queued messages on turn failure and blocks automatic replay, mature scan, and CLI backfill until resumed', async () => {
        const { store, engine, cliEmitted } = makeEngine()
        try {
            const now = Date.now()
            const session = engine.getOrCreateSession('pause-on-fail', { path: '/workspace/demo', host: 'h' }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: now, thinking: true })

            // Invoked transcript message + one immediate queued message + one mature scheduled message.
            const invoked = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'step 1' } } })
            store.messages.addMessage(session.id, userTextContent('queued step 2'), 'q-immediate')
            const scheduledQueued = store.messages.addMessage(session.id, userTextContent('scheduled step 3'), 'q-scheduled', now - 1_000)

            // Turn failure lands while queued messages are waiting.
            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: 'err-msg-1',
                    seq: scheduledQueued.seq + 1,
                    localId: null,
                    content: claudeErrorResultMessage('API failure'),
                    createdAt: now,
                    invokedAt: now
                }
            })

            const pause = engine.getQueuePauseState(session.id)
            expect(pause).toMatchObject({
                reason: 'failed',
                pausedAtSeq: scheduledQueued.seq + 1
            })
            expect(engine.getSession(session.id)?.queuePause).toEqual(pause)

            // Reconnect keepalive replay must NOT auto-drain queued messages while paused.
            const emittedBefore = cliEmitted.length
            engine.handleSessionAlive({ sid: session.id, time: now + 10, thinking: false })
            expect(cliEmitted.length).toBe(emittedBefore)

            // Mature scheduled tick must NOT auto-drain while paused.
            ;(engine as unknown as { messageService: MessageService }).messageService.releaseMatureScheduledMessages(now + 10)
            expect(cliEmitted.length).toBe(emittedBefore)

            // CLI reconnect backfill returns invoked transcript rows ONLY, holding back uninvoked queued rows.
            const backfill = engine.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 50, now: now + 10 })
            expect(backfill.map((m) => m.id)).toEqual([invoked.id])

            // Explicit resume lifts pause and releases both deliverable queued messages in seq order.
            const resumeResult = engine.resumeQueuedMessages(session.id)
            expect(resumeResult).toEqual({ resumed: true, releasedCount: 2 })
            expect(engine.getQueuePauseState(session.id)).toBeNull()
            expect(engine.getSession(session.id)?.queuePause).toBeUndefined()

            const emittedLocalIds = cliEmitted.slice(emittedBefore).map(
                (entry) => (entry.payload as { body?: { message?: { localId?: string } } }).body?.message?.localId
            )
            expect(emittedLocalIds).toEqual(['q-immediate', 'q-scheduled'])
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('pauses on explicit abort (stopped) and abnormal disconnect/crash (restarted), and lifts pause on a new immediate human message', async () => {
        const { store, engine, cliEmitted } = makeEngine()
        try {
            const now = Date.now()
            const session = engine.getOrCreateSession('pause-abort-restart', { path: '/workspace/demo', host: 'h' }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: now, thinking: true })
            store.messages.addMessage(session.id, userTextContent('queued after abort'), 'q-after-abort')

            ;(engine as unknown as { rpcGateway: { abortSession: () => Promise<void> } }).rpcGateway.abortSession = async () => {}
            await engine.abortSession(session.id)
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('stopped')

            // Future-scheduled human message keeps queue paused.
            await engine.sendMessage(session.id, {
                text: 'later prompt',
                localId: 'q-future',
                scheduledAt: now + 60_000,
                sentFrom: 'webapp'
            })
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('stopped')

            // Immediate human message starts a new turn, lifts pause, and releases prior queued row without duplicating the new message.
            const beforeSend = cliEmitted.length
            await engine.sendMessage(session.id, {
                text: 'fresh human turn',
                localId: 'human-fresh',
                sentFrom: 'webapp'
            })
            expect(engine.getQueuePauseState(session.id)).toBeNull()
            const emittedLocalIds = cliEmitted.slice(beforeSend).map(
                (entry) => (entry.payload as { body?: { message?: { localId?: string } } }).body?.message?.localId
            )
            expect(emittedLocalIds).toEqual(['human-fresh', 'q-after-abort'])

            // Abnormal session crash / error end with remaining queued row enters 'restarted' pause.
            engine.handleSessionEnd({ sid: session.id, time: now + 100, reason: 'error' })
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('restarted')

            // Reattach alive does NOT auto-replay while paused with 'restarted'.
            const beforeReattach = cliEmitted.length
            engine.handleSessionAlive({ sid: session.id, time: now + 200, thinking: false })
            expect(cliEmitted.length).toBe(beforeReattach)

            // Silence-timeout expiry (expireInactive) also pauses with 'restarted'.
            engine.resumeQueuedMessages(session.id)
            expect(engine.getQueuePauseState(session.id)).toBeNull()
            const cached = engine.getSession(session.id) as unknown as { activeAt: number; thinking: boolean }
            cached.thinking = false
            cached.activeAt = Date.now() - 120_000
            ;(engine as unknown as { expireInactive(): void }).expireInactive()
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('restarted')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not pause when there are no deliverable queued messages', async () => {
        const { store, engine } = makeEngine()
        try {
            const now = Date.now()
            const session = engine.getOrCreateSession('pause-empty', { path: '/workspace/demo', host: 'h' }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: now, thinking: true })

            ;(engine as unknown as { rpcGateway: { abortSession: () => Promise<void> } }).rpcGateway.abortSession = async () => {}
            await engine.abortSession(session.id)
            expect(engine.getQueuePauseState(session.id)).toBeNull()
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('NEVER auto-dispatches or auto-retries indeterminate or dispatching messages across every drain, backfill, and resume path', async () => {
        const store = new Store(':memory:')
        const { io, cliEmitted } = makeTrackingIo()
        const publisher = new EventPublisher({ broadcast() {} } as never, () => 'default')
        const pauseController = new QueuedMessagePauseController({
            hasDeliverableQueuedMessages: (sid) => store.messages.hasDeliverableQueuedUserMessages(sid),
            getLatestSeq: (sid) => store.messages.getMaxSeq(sid)
        })
        const service = new MessageService(
            store,
            io,
            publisher,
            undefined,
            (sid) => pauseController.isPaused(sid)
        )

        try {
            const now = Date.now()
            const session = store.sessions.getOrCreateSession('indeterminate-guard', { path: '/workspace/demo', host: 'h', flavor: 'pi' }, null, 'default')

            const indetImmediate = store.messages.addMessage(session.id, userTextContent('ambiguous immediate'), 'lid-indet-imm')
            const indetScheduled = store.messages.addMessage(session.id, userTextContent('ambiguous scheduled'), 'lid-indet-sched', now - 5_000)
            const dispatchingRow = store.messages.addMessage(session.id, userTextContent('in-flight steer'), 'lid-dispatching')
            store.messages.addMessage(session.id, userTextContent('safe queued'), 'lid-safe')

            store.messages.setMessagesDeliveryState(session.id, [indetImmediate.localId!, indetScheduled.localId!], 'indeterminate')
            store.messages.setMessagesDeliveryState(session.id, [dispatchingRow.localId!], 'dispatching')

            // 1. Reconnect immediate replay skips indeterminate & dispatching, emits only safe queued row.
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)

            // 2. Mature scheduled scan skips indeterminate scheduled row even though scheduled_at <= now.
            service.releaseMatureScheduledMessages(now)

            // 3. Explicit deliverable release skips indeterminate & dispatching.
            expect(service.releaseDeliverableQueuedMessages(session.id, now)).toBe(1)

            // 4. CLI reconnect backfill NEVER returns indeterminate or dispatching rows.
            const backfill = service.getDeliverableMessagesAfter(session.id, { afterSeq: 0, limit: 50, now })
            expect(backfill.map((m) => m.localId)).toEqual(['lid-safe'])

            // 5. Duplicate sendMessage with the indeterminate localId must NOT emit to CLI.
            const beforeDup = cliEmitted.length
            await service.sendMessage(session.id, {
                text: 'ambiguous immediate',
                localId: 'lid-indet-imm'
            })
            expect(cliEmitted.length).toBe(beforeDup)

            // 6. Pause -> Resume cycle releases ONLY the normal queued row; indeterminate stays untouched.
            pauseController.pauseIfQueued(session.id, 'failed')
            expect(pauseController.isPaused(session.id)).toBe(true)
            expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
            expect(service.releaseDeliverableQueuedMessages(session.id, now)).toBe(0)

            pauseController.resume(session.id)
            const beforeResumeRelease = cliEmitted.length
            expect(service.releaseDeliverableQueuedMessages(session.id, now)).toBe(1)

            const allEmittedLocalIds = cliEmitted.map(
                (entry) => (entry.payload as { body?: { message?: { localId?: string } } }).body?.message?.localId
            )
            expect(allEmittedLocalIds).not.toContain('lid-indet-imm')
            expect(allEmittedLocalIds).not.toContain('lid-indet-sched')
            expect(allEmittedLocalIds).not.toContain('lid-dispatching')
            expect(cliEmitted.slice(beforeResumeRelease).map(
                (entry) => (entry.payload as { body?: { message?: { localId?: string } } }).body?.message?.localId
            )).toEqual(['lid-safe'])

            // Indeterminate rows remain durable and uninvoked until explicit user retry or cancel.
            expect(store.messages.lookupQueuedMessage(session.id, indetImmediate.id).status).toBe('indeterminate')
            expect(store.messages.lookupQueuedMessage(session.id, indetScheduled.id).status).toBe('indeterminate')
            expect(store.messages.lookupQueuedMessage(session.id, dispatchingRow.id).status).toBe('dispatching')
        } finally {
            store.close()
        }
    })

    it('rejects steering an indeterminate message and lifts pause when steering a normal queued message', async () => {
        const { store, engine, cliEmitted } = makeEngine()
        try {
            const now = Date.now()
            const session = engine.getOrCreateSession(
                'steer-pause-guard',
                { path: '/workspace/demo', host: 'h', flavor: 'pi' },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: now, thinking: true })

            const indet = store.messages.addMessage(session.id, userTextContent('indet row'), 'lid-indet')
            store.messages.setMessagesDeliveryState(session.id, ['lid-indet'], 'indeterminate')
            const q1 = store.messages.addMessage(session.id, userTextContent('queued 1'), 'lid-q1')
            store.messages.addMessage(session.id, userTextContent('queued 2'), 'lid-q2')

            ;(engine as unknown as { rpcGateway: { abortSession: () => Promise<void>; steerQueuedMessage: () => Promise<{ steered: boolean }> } }).rpcGateway.abortSession = async () => {}
            ;(engine as unknown as { rpcGateway: { steerQueuedMessage: () => Promise<{ steered: boolean }> } }).rpcGateway.steerQueuedMessage = async () => ({ steered: true })

            await engine.abortSession(session.id)
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('stopped')

            // Steering an indeterminate row must be rejected and must NOT lift pause.
            const rejected = await engine.steerQueuedMessage(session.id, indet.id)
            expect(rejected.status).toBe('failed')
            expect(engine.getQueuePauseState(session.id)?.reason).toBe('stopped')

            // Steering a normal queued row lifts pause and releases the remaining queued row (never the steered or indeterminate one).
            const beforeSteer = cliEmitted.length
            const steered = await engine.steerQueuedMessage(session.id, q1.id)
            expect(steered).toEqual({ status: 'steered', localId: 'lid-q1' })
            expect(engine.getQueuePauseState(session.id)).toBeNull()

            const emittedLocalIds = cliEmitted.slice(beforeSteer).map(
                (entry) => (entry.payload as { body?: { message?: { localId?: string } } }).body?.message?.localId
            )
            expect(emittedLocalIds).toEqual(['lid-q2'])
        } finally {
            engine.stop()
            store.close()
        }
    })
})
