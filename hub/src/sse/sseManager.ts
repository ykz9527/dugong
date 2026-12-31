import { createHash, randomUUID } from 'node:crypto'
import type { SyncEvent } from '../sync/syncEngine'
import type { VisibilityState } from '../visibility/visibilityTracker'
import type { VisibilityTracker } from '../visibility/visibilityTracker'

export type SSESubscription = {
    id: string
    namespace: string
    all: boolean
    sessionId: string | null
    machineId: string | null
    /** Authenticated user ID (when personal auth is active), used for immediate revocation. */
    authUserId?: string | null
    /**
     * The workspace user this tab's screen is filtered to; null means it
     * sees everyone's work. Decides who gets a toast, and when `canReceiveEvent`
     * is set, enforces per-user event isolation.
     */
    workspaceUserId: string | null
    /**
     * An `all` subscription that renders no transcripts (the web app's
     * app-wide stream) asks to be spared other sessions' message bodies.
     * Unfiltered, they are every agent's whole output - megabytes an hour -
     * pushed to each open tab, mostly through the relay tunnel, only to be
     * dropped on arrival. Scheduled messages still go out: they change the
     * session list.
     */
    omitMessageBodies: boolean
}

type SSEConnection = SSESubscription & {
    send: (event: SyncEvent, eventId?: string) => void | Promise<void>
    sendHeartbeat: () => void | Promise<void>
    close?: () => void
    canReceiveEvent?: (event: SyncEvent) => boolean
    inflight: number
    inflightBytes: number
    pendingBytes: number
    /**
     * Non-null while a resumed connection is still writing its replay: live
     * broadcasts land here instead of on the wire so replayed events keep
     * their original order. `drainPending` flushes and clears it.
     */
    pending: Array<{ event: SyncEvent; eventId: string }> | null
}

export type SSEResumeResult = {
    /** 'ok': `replay` holds every missed event; client may skip its resync. */
    resume: 'ok' | 'gap'
    replay: Array<{ event: SyncEvent; eventId: string }>
}

/** How many broadcast events are kept for reconnect replay. */
const EVENT_BUFFER_CAPACITY = 256
/**
 * Byte budget for the replay buffer (sum of JSON-encoded events). Bounds
 * memory when large message payloads flow; evicting early just means older
 * cursors resync via REST like they always did.
 */
const EVENT_BUFFER_MAX_BYTES = 2 * 1024 * 1024

export class SSEManager {
    private readonly connections: Map<string, SSEConnection> = new Map()
    private heartbeatTimer: NodeJS.Timeout | null = null
    private readonly heartbeatMs: number
    private readonly visibilityTracker: VisibilityTracker
    /**
     * Replay ring buffer. Event ids are `${epoch}:${seq}:${nsTag}`: the epoch
     * is per-process so a cursor from before a hub restart can never match a
     * fresh buffer, seq grows monotonically within the process, and nsTag
     * binds the cursor to the namespace it was issued under - a client whose
     * token swap changed its namespace must NOT resume from the old cursor
     * (its verdict would skip the resync the new namespace needs), even
     * though replay filtering alone would never leak foreign events.
     */
    private readonly epoch = randomUUID().slice(0, 8)
    private nextSeq = 1
    private readonly eventBuffer: Array<{ seq: number; event: SyncEvent; bytes: number }> = []
    private eventBufferBytes = 0
    private readonly namespaceTags = new Map<string, string>()
    private readonly sessionVisibilityListeners = new Set<(sessionId: string, visible: boolean) => void>()
    private readonly unsubscribeVisibility: () => void

    constructor(heartbeatMs = 30_000, visibilityTracker: VisibilityTracker) {
        this.heartbeatMs = heartbeatMs
        this.visibilityTracker = visibilityTracker
        this.unsubscribeVisibility = this.visibilityTracker.onVisibilityChange?.((subscriptionId, state) => {
            const connection = this.connections.get(subscriptionId)
            if (!connection?.sessionId) {
                return
            }
            if (state === 'visible') {
                this.emitSessionVisibility(connection.sessionId, true)
            } else if (!this.hasVisibleSessionViewer(connection.sessionId)) {
                this.emitSessionVisibility(connection.sessionId, false)
            }
        }) ?? (() => {})
    }

    hasVisibleSessionViewer(sessionId: string): boolean {
        for (const connection of this.connections.values()) {
            if (connection.sessionId === sessionId && this.visibilityTracker.isVisibleConnection(connection.id)) {
                return true
            }
        }
        return false
    }

    subscribeSessionVisibility(listener: (sessionId: string, visible: boolean) => void): () => void {
        this.sessionVisibilityListeners.add(listener)
        return () => {
            this.sessionVisibilityListeners.delete(listener)
        }
    }

    private emitSessionVisibility(sessionId: string, visible: boolean): void {
        for (const listener of this.sessionVisibilityListeners) {
            listener(sessionId, visible)
        }
    }

    subscribe(options: {
        id: string
        namespace: string
        all?: boolean
        sessionId?: string | null
        machineId?: string | null
        authUserId?: string | null
        workspaceUserId?: string | null
        omitMessageBodies?: boolean
        visibility?: VisibilityState
        /** Last event id the client saw; enables replay instead of resync. */
        resumeFrom?: string | null
        canReceiveEvent?: (event: SyncEvent) => boolean
        send: (event: SyncEvent, eventId?: string) => void | Promise<void>
        sendHeartbeat: () => void | Promise<void>
        close?: () => void
    }): SSESubscription & SSEResumeResult {
        const subscription: SSEConnection = {
            id: options.id,
            namespace: options.namespace,
            all: Boolean(options.all),
            sessionId: options.sessionId ?? null,
            machineId: options.machineId ?? null,
            authUserId: options.authUserId ?? null,
            workspaceUserId: options.workspaceUserId ?? null,
            omitMessageBodies: Boolean(options.omitMessageBodies),
            canReceiveEvent: options.canReceiveEvent,
            send: options.send,
            sendHeartbeat: options.sendHeartbeat,
            close: options.close,
            inflight: 0,
            inflightBytes: 0,
            pendingBytes: 0,
            pending: null
        }

        const { resume, replay } = this.resolveResume(subscription, options.resumeFrom ?? null)
        if (replay.length > 0) {
            // Live broadcasts must not overtake the replay the caller is about
            // to write; queue them until drainPending.
            subscription.pending = []
        }

        this.connections.set(subscription.id, subscription)
        this.visibilityTracker.registerConnection(
            subscription.id,
            subscription.namespace,
            options.visibility ?? 'hidden'
        )
        if (subscription.sessionId && (options.visibility ?? 'hidden') === 'visible') {
            this.emitSessionVisibility(subscription.sessionId, true)
        }
        this.ensureHeartbeat()
        return {
            id: subscription.id,
            namespace: subscription.namespace,
            all: subscription.all,
            sessionId: subscription.sessionId,
            machineId: subscription.machineId,
            workspaceUserId: subscription.workspaceUserId,
            omitMessageBodies: subscription.omitMessageBodies,
            resume,
            replay
        }
    }

    /**
     * Flush events queued while the caller was writing a replay, then switch
     * the connection to direct delivery. Must be awaited after the replay has
     * been written; a no-op for connections that never queued.
     */
    async drainPending(id: string): Promise<void> {
        const connection = this.connections.get(id)
        if (!connection) {
            return
        }
        while (connection.pending) {
            const batch = connection.pending.splice(0)
            connection.pendingBytes = 0
            if (batch.length === 0) {
                // No await between this check and the assignment, so no
                // broadcast can slip into the queue and be dropped.
                connection.pending = null
                break
            }
            for (const item of batch) {
                try {
                    await connection.send(item.event, item.eventId)
                } catch {
                    this.unsubscribe(connection.id)
                    return
                }
            }
        }
    }

    private namespaceTag(namespace: string): string {
        const cached = this.namespaceTags.get(namespace)
        if (cached) {
            return cached
        }
        const tag = createHash('sha256').update(`${this.epoch}|${namespace}`).digest('hex').slice(0, 8)
        this.namespaceTags.set(namespace, tag)
        return tag
    }

    private eventIdFor(seq: number, namespace: string): string {
        return `${this.epoch}:${seq}:${this.namespaceTag(namespace)}`
    }

    private resolveResume(connection: SSEConnection, resumeFrom: string | null): SSEResumeResult {
        if (!resumeFrom) {
            return { resume: 'gap', replay: [] }
        }
        const parts = resumeFrom.split(':')
        if (parts.length !== 3 || parts[0] !== this.epoch) {
            return { resume: 'gap', replay: [] }
        }
        if (parts[2] !== this.namespaceTag(connection.namespace)) {
            // Cursor was issued under a different namespace (token swap on the
            // same hub): its position says nothing about what THIS namespace
            // has missed, so force the full resync.
            return { resume: 'gap', replay: [] }
        }
        const seq = Number(parts[1])
        if (!Number.isSafeInteger(seq) || seq < 1 || seq >= this.nextSeq) {
            return { resume: 'gap', replay: [] }
        }
        const oldestBuffered = this.eventBuffer[0]?.seq ?? this.nextSeq
        if (seq < oldestBuffered - 1) {
            // Events between the cursor and the buffer were evicted.
            return { resume: 'gap', replay: [] }
        }
        const replay: Array<{ event: SyncEvent; eventId: string }> = []
        for (const entry of this.eventBuffer) {
            if (entry.seq > seq && this.shouldSend(connection, entry.event)) {
                replay.push({ event: entry.event, eventId: this.eventIdFor(entry.seq, connection.namespace) })
            }
        }
        return { resume: 'ok', replay }
    }

    private recordEvent(event: SyncEvent): number {
        const seq = this.nextSeq++
        const bytes = JSON.stringify(event).length
        this.eventBuffer.push({ seq, event, bytes })
        this.eventBufferBytes += bytes
        while (
            this.eventBuffer.length > EVENT_BUFFER_CAPACITY
            || (this.eventBufferBytes > EVENT_BUFFER_MAX_BYTES && this.eventBuffer.length > 1)
        ) {
            const evicted = this.eventBuffer.shift()
            if (evicted) {
                this.eventBufferBytes -= evicted.bytes
            }
        }
        return seq
    }

    unsubscribe(id: string): void {
        const connection = this.connections.get(id)
        const wasVisibleSession = Boolean(
            connection?.sessionId && this.visibilityTracker.isVisibleConnection(id)
        )
        this.connections.delete(id)
        this.visibilityTracker.removeConnection(id)
        if (wasVisibleSession && connection?.sessionId && !this.hasVisibleSessionViewer(connection.sessionId)) {
            this.emitSessionVisibility(connection.sessionId, false)
        }
        if (this.connections.size === 0) {
            this.stopHeartbeat()
        }
    }

    /** Immediately close all live SSE streams owned by a revoked/banned user. */
    disconnectUser(authUserId: string): number {
        let count = 0
        for (const connection of [...this.connections.values()]) {
            if (connection.authUserId !== authUserId) continue
            this.unsubscribe(connection.id)
            try {
                connection.close?.()
            } catch {
                // Ignore already-aborted streams
            }
            count += 1
        }
        return count
    }

    hasSubscription(id: string): boolean {
        return this.connections.has(id)
    }

    /**
     * Toast every visible tab in `namespace` whose workspace user `accepts`
     * (default: all). Returns how many received it — a caller treats a
     * nonzero count as "someone saw it" and skips the push, so a tab that is
     * not looking at this work must not be counted.
     */
    async sendToast(
        namespace: string,
        event: Extract<SyncEvent, { type: 'toast' }>,
        accepts: (workspaceUserId: string | null) => boolean = () => true
    ): Promise<number> {
        const deliveries: Array<Promise<{ id: string; ok: boolean }>> = []
        for (const connection of this.connections.values()) {
            if (connection.namespace !== namespace) {
                continue
            }
            if (!this.visibilityTracker.isVisibleConnection(connection.id)) {
                continue
            }
            if (!accepts(connection.workspaceUserId)) {
                continue
            }

            deliveries.push(
                Promise.resolve(connection.send(event))
                    .then(() => ({ id: connection.id, ok: true }))
                    .catch(() => ({ id: connection.id, ok: false }))
            )
        }

        if (deliveries.length === 0) {
            return 0
        }

        const results = await Promise.all(deliveries)
        let successCount = 0
        for (const result of results) {
            if (result.ok) {
                successCount += 1
                continue
            }
            this.unsubscribe(result.id)
        }

        return successCount
    }

    broadcast(event: SyncEvent): void {
        if (event.type === 'session-progress') {
            this.broadcastEphemeral(event)
            return
        }
        const seq = this.recordEvent(event)
        const eventBytes = JSON.stringify(event).length * 2
        for (const connection of this.connections.values()) {
            if (!this.shouldSend(connection, event)) {
                continue
            }

            // The id is per-connection: same epoch and seq, but tagged with
            // the receiving namespace so the cursor stays bound to it.
            const eventId = this.eventIdFor(seq, connection.namespace)
            if (connection.pending) {
                if (connection.pending.length >= 4096 || connection.pendingBytes + eventBytes > 8 * 1024 * 1024) {
                    this.unsubscribe(connection.id)
                    connection.close?.()
                    continue
                }
                connection.pending.push({ event, eventId })
                connection.pendingBytes += eventBytes
                continue
            }

            if (connection.inflight >= 4096 || connection.inflightBytes + eventBytes > 8 * 1024 * 1024) {
                this.unsubscribe(connection.id)
                connection.close?.()
                continue
            }
            try {
                const result = connection.send(event, eventId)
                if (result) {
                    connection.inflight++
                    connection.inflightBytes += eventBytes
                    void Promise.resolve(result).catch(() => {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }).finally(() => { connection.inflight--; connection.inflightBytes -= eventBytes })
                }
            } catch {
                this.unsubscribe(connection.id)
                connection.close?.()
            }
        }
    }

    stop(): void {
        this.stopHeartbeat()
        this.unsubscribeVisibility()
        this.sessionVisibilityListeners.clear()
        for (const id of this.connections.keys()) {
            this.visibilityTracker.removeConnection(id)
        }
        this.connections.clear()
    }

    private ensureHeartbeat(): void {
        if (this.heartbeatTimer || this.heartbeatMs <= 0) {
            return
        }

        this.heartbeatTimer = setInterval(() => {
            for (const connection of this.connections.values()) {
                void Promise.resolve(connection.sendHeartbeat()).catch(() => {
                    this.unsubscribe(connection.id)
                })
            }
        }, this.heartbeatMs)
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) {
            return
        }

        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
    }

    /**
     * Live-only events (turn progress, about once a second per busy
     * session): no sequence number, no replay buffer, so they can neither
     * evict real events from the resume window nor be replayed stale. Only
     * the open session's own stream gets them.
     */
    private broadcastEphemeral(event: Extract<SyncEvent, { type: 'session-progress' }>): void {
        for (const connection of this.connections.values()) {
            if (connection.pending || connection.sessionId !== event.sessionId) {
                continue
            }
            if (!event.namespace || event.namespace !== connection.namespace) {
                continue
            }
            if (connection.canReceiveEvent && !connection.canReceiveEvent(event)) {
                continue
            }
            void Promise.resolve(connection.send(event)).catch(() => {
                this.unsubscribe(connection.id)
            })
        }
    }

    private shouldSend(connection: SSEConnection, event: SyncEvent): boolean {
        if (event.type !== 'connection-changed') {
            const eventNamespace = event.namespace
            if (!eventNamespace || eventNamespace !== connection.namespace) {
                return false
            }
            if (connection.canReceiveEvent && !connection.canReceiveEvent(event)) {
                return false
            }
        }

        if (event.type === 'message-received' || event.type === 'scheduled-matured') {
            if (connection.sessionId === event.sessionId) {
                return true
            }
            if (!connection.all) {
                return false
            }
            return !(connection.omitMessageBodies
                && event.type === 'message-received'
                && event.message.scheduledAt == null)
        }

        if (event.type === 'connection-changed') {
            return true
        }

        if (connection.all) {
            return true
        }

        if ('sessionId' in event && connection.sessionId === event.sessionId) {
            return true
        }

        if ('machineId' in event && connection.machineId === event.machineId) {
            return true
        }

        return false
    }
}
