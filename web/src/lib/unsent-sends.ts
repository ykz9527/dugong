/**
 * Text of a send whose request has not come back yet, per session. The
 * composer clears on send, so a reload while the request is still waiting
 * (for instance queued in the browser behind other connections) used to lose
 * the text. The next composer for that session puts it back instead.
 * sessionStorage: survives a reload of the same tab, nothing more.
 */
const STORAGE_KEY = 'hapi:unsent-sends'

type UnsentMap = Record<string, { localId: string; text: string; page: string }>

// Marks entries written by this page load: those requests may still be in
// flight (switching sessions remounts the composer), so only an earlier
// load's entries are handed back.
const PAGE_ID = Math.random().toString(36).slice(2)

// A reload cancels the request in flight, which settles it as a failure on
// the way out. That failure must not erase the text the next load restores.
let leaving = false
if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => { leaving = true })
    window.addEventListener('pagehide', () => { leaving = true })
    window.addEventListener('pageshow', () => { leaving = false })
}

function read(): UnsentMap {
    try {
        const raw = sessionStorage.getItem(STORAGE_KEY)
        const parsed: unknown = raw ? JSON.parse(raw) : null
        return parsed && typeof parsed === 'object' ? parsed as UnsentMap : {}
    } catch {
        return {}
    }
}

function write(map: UnsentMap): void {
    try {
        if (Object.keys(map).length === 0) sessionStorage.removeItem(STORAGE_KEY)
        else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(map))
    } catch {
        // Storage full or unavailable: nothing to keep.
    }
}

export function markUnsent(sessionId: string, localId: string, text: string): void {
    if (!text.trim()) return
    const map = read()
    map[sessionId] = { localId, text, page: PAGE_ID }
    write(map)
}

/** The request settled (either way); a failure hands the text back itself. */
export function clearUnsent(sessionId: string, localId: string): void {
    if (leaving) return
    const map = read()
    if (map[sessionId]?.localId !== localId) return
    delete map[sessionId]
    write(map)
}

/** Text a reload interrupted, removed as it is handed out. */
export function takeUnsentText(sessionId: string): string {
    const map = read()
    const entry = map[sessionId]
    if (!entry || entry.page === PAGE_ID) return ''
    delete map[sessionId]
    write(map)
    return typeof entry.text === 'string' ? entry.text : ''
}
