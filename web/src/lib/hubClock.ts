// The hub stamps turn starts and progress on its own clock. A phone's clock
// can be seconds off, which would make a live "elapsed" read wrong or even
// negative, so the SSE stream's hub timestamps (connect, heartbeat) give the
// offset between the two clocks.

let offsetMs = 0

/** Record a hub timestamp that was just received. */
export function noteHubTime(hubMs: unknown, localMs: number = Date.now()): void {
    if (typeof hubMs === 'number' && Number.isFinite(hubMs) && hubMs > 0) {
        offsetMs = hubMs - localMs
    }
}

/** The hub's clock now, from a local reading. */
export function hubNow(localMs: number = Date.now()): number {
    return localMs + offsetMs
}

export function resetHubClockForTests(): void {
    offsetMs = 0
}
