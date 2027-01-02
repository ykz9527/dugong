import type { AssistantChannelBindingStatus } from '@hapi/protocol'
import type { StoredAssistantChannelBinding, StoredChannelCredentials } from '../store'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Minimal WebSocket surface implemented by Bun's global WebSocket and test doubles. */
export type WebSocketLike = {
    readonly readyState: number
    send(data: string | Uint8Array | ArrayBuffer): void
    close(code?: number, reason?: string): void
    addEventListener(type: 'open', listener: () => void): void
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
    addEventListener(type: 'error', listener: (event: unknown) => void): void
    addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void
    removeEventListener(type: string, listener: (...args: never[]) => void): void
}

export type WebSocketFactory = (url: string, options?: { headers?: Record<string, string> }) => WebSocketLike

export const WS_READY_STATE_OPEN = 1

export type ChannelReplyContext = {
    /** Feishu / QQ inbound message id for passive reply. */
    messageId?: string
    /** DingTalk temporary session webhook for zero-extra-permission reply. */
    sessionWebhook?: string
    sessionWebhookExpiredAt?: number
}

export type InboundChannelMessage = {
    senderId: string
    text: string
    messageId?: string
    replyContext?: ChannelReplyContext
}

export type ChannelSendResult = {
    messageId?: string
    /** True when the platform refused an unsolicited proactive push (caller should enqueue offline). */
    proactiveRejected?: boolean
}

export type ChannelVerifyResult = {
    botName?: string
}

export type ChannelMonitorCallbacks = {
    getBinding: () => StoredAssistantChannelBinding | null
    onInbound: (msg: InboundChannelMessage) => Promise<void>
    onStatus: (status: AssistantChannelBindingStatus, lastError?: string | null) => void
    onBotName?: (botName: string) => void
    log: (message: string) => void
    logError: (message: string, error?: unknown) => void
}

export interface ChannelAdapter {
    verifyCredentials(credentials: StoredChannelCredentials): Promise<ChannelVerifyResult>
    runMonitor(bindingId: string, callbacks: ChannelMonitorCallbacks, signal: AbortSignal): Promise<void>
    sendText(
        binding: StoredAssistantChannelBinding,
        text: string,
        replyContext?: ChannelReplyContext
    ): Promise<ChannelSendResult>
    clearCache?(bindingId: string): void
}

export class ChannelAuthError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ChannelAuthError'
    }
}

export function createDefaultWebSocket(url: string, options?: { headers?: Record<string, string> }): WebSocketLike {
    const WsCtor = globalThis.WebSocket as unknown as new (
        url: string,
        options?: { headers?: Record<string, string> }
    ) => WebSocketLike
    return options?.headers ? new WsCtor(url, { headers: options.headers }) : new WsCtor(url)
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        timer.unref?.()
        const onAbort = () => {
            clearTimeout(timer)
            resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

export async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
    if (data instanceof Uint8Array) return data
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
        return new Uint8Array(await data.arrayBuffer())
    }
    return null
}

/** Bounded FIFO set for deduplicating re-delivered IM events. */
export class BoundedDedupeSet {
    private readonly items = new Set<string>()

    constructor(private readonly maxSize = 500) {}

    has(key: string): boolean {
        return this.items.has(key)
    }

    add(key: string): void {
        if (this.items.has(key)) return
        this.items.add(key)
        if (this.items.size > this.maxSize) {
            const oldest = this.items.values().next().value
            if (oldest !== undefined) this.items.delete(oldest)
        }
    }
}
