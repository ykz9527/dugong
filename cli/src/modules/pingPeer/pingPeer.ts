/**
 * Resume-if-inactive + wait-active + POST /cli/peers/sessions/:id/messages,
 * plus read-only inspectPeer (GET session + messages, never resume).
 *
 * Shared by `dugong ping-peer` / `dugong inspect-peer` and MCP `ping_peer` /
 * `inspect_peer` / `list_peers`. Authenticates directly against the CLI-plane
 * `/cli/peers/*` routes with `CLI_API_TOKEN[:namespace]`, passing
 * `X-Dugong-Caller-Session-Id` when invoked from a session so the hub enforces
 * Better Auth member isolation. Callers must not invent parallel auth or
 * arbitrary hosts.
 */

import axios, { type AxiosInstance } from 'axios'
import { extractAssistantPlainText, isObject } from '@hapi/protocol'
import { normalizeSessionIdPrefix } from '@hapi/protocol/sessionCitation'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'

export type PingPeerErrorCode =
    | 'bad_args'
    | 'auth_failed'
    | 'not_found'
    | 'ambiguous'
    | 'resume_failed'
    | 'timeout'
    | 'send_failed'

export class PingPeerError extends Error {
    readonly code: PingPeerErrorCode

    constructor(code: PingPeerErrorCode, message: string) {
        super(message)
        this.name = 'PingPeerError'
        this.code = code
    }
}

export type PingPeerSessionSummary = {
    id: string
    active: boolean
    thinking?: boolean
    updatedAt?: number
    metadata?: {
        name?: string
        flavor?: string | null
        path?: string | null
        lifecycleState?: string | null
        piSessionId?: string
        summary?: { text?: string } | null
    } | null
}

export const CLI_CALLER_SESSION_HEADER = 'X-Dugong-Caller-Session-Id'

export type PingPeerOptions = {
    sessionIdPrefix: string
    message: string
    callerSessionId?: string
    waitActiveSecs?: number
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    onProgress?: (message: string) => void
}

export type PingPeerResult = {
    sessionId: string
    name: string
    resumed: boolean
}

export type ListPeerSessionsOptions = {
    callerSessionId?: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    limit?: number
    /** Hub sort before limit truncation. Peer discovery defaults to newest updatedAt. */
    order?: 'updatedAt'
}

const DEFAULT_WAIT_ACTIVE_SECS = 60
const POLL_ACTIVE_MS = 2_000
const POLL_PI_READY_MS = 1_000

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

const AUTH_RECOVERY_HINT =
    'On a remote runner, set DUGONG_API_URL to the runner hub, and set CLI_API_TOKEN ' +
    'or run `dugong auth login` to save the token. Inside a dugong session prefer MCP ' +
    '`list_peers` / `ping_peer` / `inspect_peer`, which use the session CLI credentials.'

function resolveApiUrl(apiUrl?: string): string {
    const raw = (apiUrl ?? configuration.apiUrl).trim().replace(/\/+$/, '')
    if (!raw) {
        throw new PingPeerError(
            'bad_args',
            `dugong hub URL is empty. ${AUTH_RECOVERY_HINT}`
        )
    }
    // Peer messaging only targets the configured hub - never accept host overrides
    // from MCP tool args (security: same hub/token/namespace only).
    return raw
}

function resolveAccessToken(accessToken?: string): string {
    let token = ''
    try {
        token = (accessToken ?? getAuthToken()).trim()
    } catch {
        token = (accessToken ?? '').trim()
    }
    if (!token) {
        throw new PingPeerError(
            'bad_args',
            `CLI_API_TOKEN is required (run \`dugong auth login\`). ${AUTH_RECOVERY_HINT}`
        )
    }
    return token
}

function authHeaders(accessToken: string, callerSessionId?: string): Record<string, string> {
    const trimmedCaller = callerSessionId?.trim()
    return buildHubRequestHeaders({
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(trimmedCaller ? { [CLI_CALLER_SESSION_HEADER]: trimmedCaller } : {})
    })
}

export function resolveSessionByPrefix(
    sessions: PingPeerSessionSummary[],
    prefix: string
): PingPeerSessionSummary {
    const trimmed = prefix.trim()
    if (!trimmed) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }

    const exact = sessions.filter((session) => session.id === trimmed)
    if (exact.length === 1) {
        return exact[0]!
    }

    const matches = sessions.filter((session) => session.id.startsWith(trimmed))
    if (matches.length === 0) {
        throw new PingPeerError('not_found', `no session matching prefix '${trimmed}'`)
    }
    if (matches.length > 1) {
        const sample = matches.slice(0, 5).map((session) => session.id.slice(0, 8)).join(', ')
        throw new PingPeerError(
            'ambiguous',
            `prefix '${trimmed}' matches ${matches.length} sessions (${sample}${matches.length > 5 ? ', ...' : ''}); use a longer prefix`
        )
    }
    return matches[0]!
}

async function listSessions(
    apiUrl: string,
    accessToken: string,
    http: AxiosInstance,
    options: { limit?: number; order?: 'updatedAt'; callerSessionId?: string } = {}
): Promise<PingPeerSessionSummary[]> {
    const params: Record<string, string | number> = {}
    if (options.limit !== undefined) {
        params.limit = options.limit
    }
    if (options.order !== undefined) {
        params.order = options.order
    }
    let response
    try {
        response = await http.get(
            `${apiUrl}/cli/peers/sessions`,
            {
                headers: authHeaders(accessToken, options.callerSessionId),
                // Omit params when unbounded so ping/inspect keep full-namespace resolution.
                ...(Object.keys(params).length > 0 ? { params } : {}),
                timeout: 15_000,
                validateStatus: () => true
            }
        )
    } catch (error) {
        throw new PingPeerError(
            'auth_failed',
            `failed to list sessions (${error instanceof Error ? error.message : String(error)}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
        )
    }
    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new PingPeerError(
            'auth_failed',
            `failed to list sessions (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
        )
    }
    const body = response.data
    const sessions = Array.isArray(body?.sessions)
        ? body.sessions
        : Array.isArray(body)
            ? body
            : null
    if (!sessions) {
        throw new PingPeerError('auth_failed', 'failed to list sessions (unexpected response)')
    }
    return sessions as PingPeerSessionSummary[]
}

async function getSession(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    http: AxiosInstance,
    callerSessionId?: string
): Promise<PingPeerSessionSummary> {
    const response = await http.get(
        `${apiUrl}/cli/peers/sessions/${encodeURIComponent(sessionId)}`,
        {
            headers: authHeaders(accessToken, callerSessionId),
            timeout: 10_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || !response.data?.session) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        const code: PingPeerErrorCode = response.status === 401 || response.status === 403 ? 'auth_failed' : 'not_found'
        throw new PingPeerError(code, `failed to load session ${sessionId} (${detail})`)
    }
    return response.data.session as PingPeerSessionSummary
}

async function resumeSession(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    http: AxiosInstance,
    callerSessionId?: string
): Promise<void> {
    const response = await http.post(
        `${apiUrl}/cli/peers/sessions/${encodeURIComponent(sessionId)}/resume`,
        {},
        {
            headers: authHeaders(accessToken, callerSessionId),
            timeout: 30_000,
            validateStatus: () => true
        }
    )
    if (response.data?.type === 'success') {
        return
    }
    const detail = typeof response.data?.message === 'string'
        ? response.data.message
        : typeof response.data?.error === 'string'
            ? response.data.error
            : typeof response.data?.code === 'string'
                ? response.data.code
                : `HTTP ${response.status}`
    const code: PingPeerErrorCode = response.status === 401 || response.status === 403 ? 'auth_failed' : 'resume_failed'
    throw new PingPeerError(code, `resume failed: ${detail}`)
}

async function waitUntilActive(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    waitActiveSecs: number,
    http: AxiosInstance,
    sleep: (ms: number) => Promise<void>,
    now: () => number,
    onProgress?: (message: string) => void,
    callerSessionId?: string
): Promise<void> {
    const deadline = now() + waitActiveSecs * 1000
    onProgress?.(`waiting up to ${waitActiveSecs}s for active state...`)
    while (now() < deadline) {
        const session = await getSession(apiUrl, accessToken, sessionId, http, callerSessionId)
        if (session.active) {
            return
        }
        await sleep(POLL_ACTIVE_MS)
    }
    throw new PingPeerError(
        'timeout',
        `session did not become active within ${waitActiveSecs}s; runner may have failed to spawn`
    )
}

async function waitForPiReady(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    waitActiveSecs: number,
    http: AxiosInstance,
    sleep: (ms: number) => Promise<void>,
    now: () => number,
    onProgress?: (message: string) => void,
    callerSessionId?: string
): Promise<void> {
    // active can precede piSessionId (tiann/hapi#1143). Instant /messages before
    // get_state settles wedges (Prompt accepted / agent_start / silence).
    onProgress?.(`flavor=pi - waiting up to ${waitActiveSecs}s for metadata.piSessionId...`)
    const deadline = now() + waitActiveSecs * 1000
    while (now() < deadline) {
        const session = await getSession(apiUrl, accessToken, sessionId, http, callerSessionId)
        const piSessionId = session.metadata?.piSessionId
        if (typeof piSessionId === 'string' && piSessionId.length > 0) {
            onProgress?.(`piSessionId=${piSessionId}`)
            return
        }
        await sleep(POLL_PI_READY_MS)
    }
    throw new PingPeerError(
        'timeout',
        `piSessionId never appeared within ${waitActiveSecs}s; refusing to send (would likely wedge - see #1143)`
    )
}

async function sendMessage(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    message: string,
    http: AxiosInstance,
    callerSessionId?: string
): Promise<void> {
    const response = await http.post(
        `${apiUrl}/cli/peers/sessions/${encodeURIComponent(sessionId)}/messages`,
        { text: message },
        {
            headers: authHeaders(accessToken, callerSessionId),
            timeout: 30_000,
            validateStatus: () => true
        }
    )
    if (response.status >= 200 && response.status < 300 && response.data?.ok === true) {
        return
    }
    const detail = typeof response.data?.error === 'string'
        ? response.data.error
        : typeof response.data?.code === 'string'
            ? response.data.code
            : `HTTP ${response.status}`
    const code: PingPeerErrorCode = response.status === 401 || response.status === 403 ? 'auth_failed' : 'send_failed'
    throw new PingPeerError(code, `send failed: ${detail}`)
}

export async function listPeerSessions(
    options: ListPeerSessionsOptions = {}
): Promise<PingPeerSessionSummary[]> {
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    return listSessions(apiUrl, accessToken, http, {
        limit: options.limit ?? 200,
        order: options.order ?? 'updatedAt',
        callerSessionId: options.callerSessionId
    })
}

export type FormatPeerSessionsListOptions = {
    /** Max rows to print (default 30). */
    maxRows?: number
    /** Omit this session id (the caller) from the shortlist. */
    excludeSessionId?: string
    /**
     * When the fetch was intentionally bounded, signal overflow without claiming
     * an exact omitted count from the sample.
     */
    hasMore?: boolean
}

const MAX_PEER_LABEL_CHARS = 255

/**
 * Hub fetch size for peer discovery: enough rows for the requested page, plus
 * padding for caller exclusion and an overflow probe. Caps at hub max (500).
 */
export function peerListFetchLimit(requestedLimit: number, options?: { excludeCaller?: boolean }): number {
    const limit = Math.max(1, Math.floor(requestedLimit))
    const pad = options?.excludeCaller ? 2 : 1
    return Math.min(500, limit + pad)
}

/**
 * Web-parity title for peer shortlists: name → summary.text → basename(path) → id prefix.
 * Collapses whitespace so agent-readable rows stay one line each.
 */
export function resolvePeerSessionLabel(session: PingPeerSessionSummary): string {
    const meta = session.metadata
    const pathLabel = meta?.path?.split(/[\\/]/).filter(Boolean).pop()?.trim()
    const raw = meta?.name?.trim()
        || meta?.summary?.text?.trim()
        || pathLabel
        || session.id.slice(0, 8)
    const collapsed = raw.replace(/\s+/g, ' ').trim()
    if (!collapsed) {
        return session.id.slice(0, 8)
    }
    return collapsed.length > MAX_PEER_LABEL_CHARS
        ? collapsed.slice(0, MAX_PEER_LABEL_CHARS)
        : collapsed
}

/**
 * Human/agent-readable shortlist for MCP `list_peers` and `dugong ping-peer --list`.
 * Newest `updatedAt` first. Same hub/namespace as the caller credentials.
 */
export function formatPeerSessionsList(
    sessions: PingPeerSessionSummary[],
    options: FormatPeerSessionsListOptions = {}
): string {
    const maxRows = options.maxRows ?? 30
    const excludeId = options.excludeSessionId?.trim() ?? ''
    const filtered = excludeId
        ? sessions.filter((session) => session.id !== excludeId)
        : sessions
    if (filtered.length === 0) {
        return 'No peer sessions found on this hub/namespace.'
    }
    const sorted = [...filtered].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const rows = sorted.slice(0, Math.max(1, maxRows)).map((session) => {
        const flavor = session.metadata?.flavor ?? '?'
        const name = resolvePeerSessionLabel(session)
        return `  ${session.id}  active=${session.active}  flavor=${flavor}  ${name}`
    })
    const omitted = sorted.length - rows.length
    if (options.hasMore) {
        rows.push('  … more sessions available (narrow with inspect_peer / ping_peer by id)')
    } else if (omitted > 0) {
        rows.push(`  … ${omitted} more (narrow with inspect_peer / ping_peer by id)`)
    }
    return rows.join('\n')
}

export async function pingPeer(options: PingPeerOptions): Promise<PingPeerResult> {
    const prefix = normalizeSessionIdPrefix(options.sessionIdPrefix ?? '')
    const message = options.message ?? ''
    if (!prefix) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    if (!message) {
        throw new PingPeerError('bad_args', 'message is required')
    }

    const waitActiveSecs = options.waitActiveSecs ?? DEFAULT_WAIT_ACTIVE_SECS
    if (!Number.isFinite(waitActiveSecs) || waitActiveSecs <= 0) {
        throw new PingPeerError('bad_args', 'waitActiveSecs must be a positive number')
    }

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const callerSessionId = options.callerSessionId
    const http = options.http ?? axios
    const sleep = options.sleep ?? defaultSleep
    const now = options.now ?? Date.now
    const onProgress = options.onProgress

    const sessions = await listSessions(apiUrl, accessToken, http, { callerSessionId })
    const matched = resolveSessionByPrefix(sessions, prefix)
    const name = resolvePeerSessionLabel(matched)
    onProgress?.(`resolved ${matched.id}  active=${matched.active}  name="${name}"`)

    let resumed = false
    const ensureActive = async (progressMessage: string): Promise<PingPeerSessionSummary> => {
        const session = await getSession(apiUrl, accessToken, matched.id, http, callerSessionId)
        if (session.active) {
            return session
        }
        onProgress?.(progressMessage)
        await resumeSession(apiUrl, accessToken, matched.id, http, callerSessionId)
        resumed = true
        await waitUntilActive(apiUrl, accessToken, matched.id, waitActiveSecs, http, sleep, now, onProgress, callerSessionId)
        onProgress?.('session active')
        return getSession(apiUrl, accessToken, matched.id, http, callerSessionId)
    }

    // Prefer the list snapshot for the first resume decision, then re-check before
    // send so a flip to inactive between list and POST cannot 409 (#1195).
    if (!matched.active) {
        await ensureActive('requesting resume...')
    }

    let live = await ensureActive('session went inactive before send; requesting resume...')
    if (live.metadata?.flavor === 'pi') {
        await waitForPiReady(apiUrl, accessToken, matched.id, waitActiveSecs, http, sleep, now, onProgress, callerSessionId)
        const beforePiResume = resumed
        live = await ensureActive('session went inactive before send; requesting resume...')
        if (resumed && !beforePiResume && live.metadata?.flavor === 'pi') {
            // Fresh agent after mid-wait resume: wait for piSessionId again (#1143).
            await waitForPiReady(apiUrl, accessToken, matched.id, waitActiveSecs, http, sleep, now, onProgress, callerSessionId)
            live = await ensureActive('session went inactive before send; requesting resume...')
        }
    }

    onProgress?.(`sending message (${message.length} chars)...`)
    await sendMessage(apiUrl, accessToken, matched.id, message, http, callerSessionId)

    return {
        sessionId: matched.id,
        name,
        resumed
    }
}

export function exitCodeForPingPeerError(error: PingPeerError): number {
    switch (error.code) {
        case 'bad_args':
        case 'auth_failed':
        case 'not_found':
        case 'ambiguous':
            return 2
        case 'resume_failed':
            return 3
        case 'timeout':
        case 'send_failed':
            return 4
        default:
            return 1
    }
}

// ── inspect_peer (read twin; no resume) ─────────────────────────────────────

export type InspectPeerOptions = {
    sessionIdPrefix: string
    /** Recent message page size (default 30, clamped 1..100). */
    messageLimit?: number
    callerSessionId?: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

export type InspectPeerMessage = {
    id: string
    role: string
    text: string
    createdAt: number | null
}

export type InspectPeerResult = {
    sessionId: string
    name: string
    active: boolean
    thinking: boolean
    flavor: string | null
    path: string | null
    lifecycleState: string | null
    updatedAt: number | null
    messages: InspectPeerMessage[]
}

const DEFAULT_INSPECT_MESSAGE_LIMIT = 30
const MAX_INSPECT_MESSAGE_LIMIT = 100
const MAX_SNIPPET_CHARS = 1_200

function clampInspectMessageLimit(raw: number | undefined): number {
    const n = raw ?? DEFAULT_INSPECT_MESSAGE_LIMIT
    if (!Number.isFinite(n)) {
        throw new PingPeerError('bad_args', 'messageLimit must be a number')
    }
    return Math.min(MAX_INSPECT_MESSAGE_LIMIT, Math.max(1, Math.floor(n)))
}

function extractUserPlainText(inner: unknown): string | null {
    if (typeof inner === 'string' && inner.trim()) return inner
    if (!isObject(inner)) return null
    if (typeof inner.text === 'string' && inner.text.trim()) return inner.text
    if (isObject(inner.content) && typeof inner.content.text === 'string' && inner.content.text.trim()) {
        return inner.content.text
    }
    return null
}

/** Best-effort text from a hub message row; skip tool-call / empty noise. */
export function extractInspectMessageSnippet(content: unknown): InspectPeerMessage | null {
    if (!isObject(content)) return null
    const role = typeof content.role === 'string' ? content.role : 'unknown'
    const inner = content.content
    let text: string | null = null
    if (role === 'user') {
        text = extractUserPlainText(inner)
    } else {
        text = extractAssistantPlainText(inner)
        if (!text) text = extractUserPlainText(inner)
    }
    if (!text) return null
    const trimmed = text.replace(/\s+/g, ' ').trim()
    if (!trimmed) return null
    const snippet = trimmed.length > MAX_SNIPPET_CHARS
        ? `${trimmed.slice(0, MAX_SNIPPET_CHARS)}…`
        : trimmed
    return {
        id: typeof content.id === 'string' ? content.id : '',
        role,
        text: snippet,
        createdAt: null
    }
}

async function fetchSessionMessages(
    apiUrl: string,
    accessToken: string,
    sessionId: string,
    limit: number,
    http: AxiosInstance,
    callerSessionId?: string
): Promise<InspectPeerMessage[]> {
    const response = await http.get(
        `${apiUrl}/cli/peers/sessions/${encodeURIComponent(sessionId)}/messages`,
        {
            headers: authHeaders(accessToken, callerSessionId),
            params: { limit },
            timeout: 20_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        const code: PingPeerErrorCode = response.status === 401 || response.status === 403 ? 'auth_failed' : 'not_found'
        throw new PingPeerError(code, `failed to load messages for ${sessionId} (${detail})`)
    }
    const rows = Array.isArray(response.data?.messages) ? response.data.messages : []
    const out: InspectPeerMessage[] = []
    for (const row of rows) {
        if (!isObject(row)) continue
        const snippet = extractInspectMessageSnippet(row.content)
        if (!snippet) continue
        out.push({
            ...snippet,
            id: typeof row.id === 'string' ? row.id : snippet.id,
            createdAt: typeof row.createdAt === 'number' ? row.createdAt : null
        })
    }
    return out
}

/**
 * Resolve a peer by id/prefix and return metadata + recent text messages.
 * Read-only: never resumes inactive sessions (unlike `pingPeer`).
 */
export async function inspectPeer(options: InspectPeerOptions): Promise<InspectPeerResult> {
    const prefix = normalizeSessionIdPrefix(options.sessionIdPrefix ?? '')
    if (!prefix) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    const messageLimit = clampInspectMessageLimit(options.messageLimit)

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const callerSessionId = options.callerSessionId
    const http = options.http ?? axios

    const sessions = await listSessions(apiUrl, accessToken, http, { callerSessionId })
    const matched = resolveSessionByPrefix(sessions, prefix)
    const live = await getSession(apiUrl, accessToken, matched.id, http, callerSessionId)
    const meta = live.metadata ?? matched.metadata ?? null
    const messages = await fetchSessionMessages(apiUrl, accessToken, matched.id, messageLimit, http, callerSessionId)

    return {
        sessionId: matched.id,
        name: resolvePeerSessionLabel({ ...matched, metadata: meta ?? matched.metadata ?? null }),
        active: live.active,
        thinking: Boolean(live.thinking),
        flavor: typeof meta?.flavor === 'string' ? meta.flavor : null,
        path: typeof meta?.path === 'string' ? meta.path : null,
        lifecycleState: typeof meta?.lifecycleState === 'string' ? meta.lifecycleState : null,
        updatedAt: typeof live.updatedAt === 'number'
            ? live.updatedAt
            : typeof matched.updatedAt === 'number'
                ? matched.updatedAt
                : null,
        messages
    }
}

/** Human/agent-readable report for MCP tool results and CLI stdout. */
export function formatInspectPeerReport(result: InspectPeerResult): string {
    const lines: string[] = [
        `sessionId: ${result.sessionId}`,
        `path: /sessions/${result.sessionId}`,
        `name: ${result.name}`,
        `flavor: ${result.flavor ?? '(unknown)'}`,
        `active: ${result.active}`,
        `thinking: ${result.thinking}`,
        `lifecycle: ${result.lifecycleState ?? '(none)'}`,
        `cwd: ${result.path ?? '(unknown)'}`,
        `updatedAt: ${result.updatedAt ?? '(unknown)'}`,
        `messages (text snippets, newest page): ${result.messages.length}`
    ]
    if (result.messages.length === 0) {
        lines.push('(no extractable user/assistant text in this page)')
    } else {
        for (const message of result.messages) {
            lines.push(`[${message.role}] ${message.text}`)
        }
    }
    return lines.join('\n')
}
