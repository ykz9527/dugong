import {
    AGENT_MESSAGE_PAYLOAD_TYPE,
    getFlavorLabel,
    isObject,
    safeStringify,
    type AgentFlavor
} from '@hapi/protocol'
import {
    isClaudeChatVisibleMessage,
    stripNotifySummaryFooter,
    unwrapRoleWrappedRecordEnvelope
} from '@hapi/protocol/messages'
import type { StoredMessage, StoredScratchlistEntry } from '../store'
import type { Session } from './syncEngine'

export const DEFAULT_HANDOFF_MAX_TRANSCRIPT_CHARS = 60_000
export const MIN_HANDOFF_MAX_TRANSCRIPT_CHARS = 4_000
export const MAX_HANDOFF_MAX_TRANSCRIPT_CHARS = 200_000

const MAX_TOOL_INPUT_CHARS = 160
const MAX_TOOL_RESULT_CHARS = 240
const MAX_HANDOFF_TITLE_CHARS = 120
const OPENING_USER_BUDGET_RATIO = 0.15
const MIN_OPENING_USER_BUDGET_CHARS = 1_000

export type HandoffEntry = {
    role: 'user' | 'assistant'
    text: string
    streamId?: string
}

export type BuildSessionHandoffPromptInput = {
    session: Session
    messages: readonly StoredMessage[]
    scratchlist?: readonly StoredScratchlistEntry[]
    targetAgent: AgentFlavor
    directory: string
    instruction?: string
    maxTranscriptChars?: number
    includeToolSummary?: boolean
    includeScratchlist?: boolean
}

export type BuiltSessionHandoffPrompt = {
    prompt: string
    title: string
    includedMessages: number
    totalMessages: number
    truncated: boolean
}

function truncateInline(value: string, maxLength: number): string {
    const collapsed = value.replace(/\s+/g, ' ').trim()
    if (collapsed.length <= maxLength) return collapsed
    return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`
}

function truncateBlock(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value
    return `${value.slice(0, Math.max(1, maxLength - 1))}…`
}

function formatToolInputSnippet(input: unknown): string {
    if (input == null) return ''
    const serialized = safeStringify(input).trim()
    if (!serialized || serialized === '{}') return ''
    return ` — ${truncateInline(serialized, MAX_TOOL_INPUT_CHARS)}`
}

function formatToolResultSnippet(output: unknown, isError: boolean): string {
    const label = isError ? 'Tool error' : 'Tool result'
    if (output == null) return `- ${label}`
    const text = typeof output === 'string' ? output : safeStringify(output)
    const snippet = truncateInline(text, MAX_TOOL_RESULT_CHARS)
    return snippet ? `- ${label}: ${snippet}` : `- ${label}`
}

function formatAttachments(raw: unknown): string {
    if (!Array.isArray(raw) || raw.length === 0) return ''
    const lines: string[] = []
    for (const item of raw) {
        if (!isObject(item) || typeof item.filename !== 'string') continue
        const mime = typeof item.mimeType === 'string' ? item.mimeType : 'unknown'
        const pathNote = typeof item.path === 'string' && item.path.trim() ? `, path: ${item.path.trim()}` : ''
        lines.push(`- Attachment: ${item.filename} (${mime}${pathNote})`)
    }
    return lines.length > 0 ? `\n\n${lines.join('\n')}` : ''
}

function extractUserEntry(content: unknown): HandoffEntry | null {
    if (typeof content === 'string') {
        const text = content.trim()
        return text ? { role: 'user', text } : null
    }
    if (Array.isArray(content)) {
        const parts = content.flatMap((block) => {
            if (!isObject(block)) return []
            if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
                const text = block.text.trim()
                return text ? [text] : []
            }
            return []
        })
        const joined = parts.join('\n').trim()
        return joined ? { role: 'user', text: joined } : null
    }
    if (isObject(content) && (content.type === 'text' || content.type === 'input_text') && typeof content.text === 'string') {
        const text = content.text.trim()
        const attachments = formatAttachments(content.attachments)
        if (!text && !attachments) return null
        return { role: 'user', text: `${text}${attachments}`.trim() }
    }
    return null
}

function extractClaudeAssistantBlocks(blocks: readonly unknown[], includeToolSummary: boolean): string[] {
    const parts: string[] = []
    for (const block of blocks) {
        if (!isObject(block) || typeof block.type !== 'string') continue
        if (block.type === 'text' && typeof block.text === 'string') {
            const text = stripNotifySummaryFooter(block.text).trim()
            if (text) parts.push(text)
            continue
        }
        if (includeToolSummary && block.type === 'tool_use' && typeof block.name === 'string') {
            parts.push(`- Tool: ${block.name}${formatToolInputSnippet(block.input)}`)
        }
    }
    return parts
}

function extractClaudeUserOutputBlocks(content: unknown, includeToolSummary: boolean): string[] {
    if (!Array.isArray(content)) return []
    const parts: string[] = []
    for (const block of content) {
        if (!isObject(block) || typeof block.type !== 'string') continue
        if (includeToolSummary && block.type === 'tool_result') {
            const rawContent = Array.isArray(block.content)
                ? block.content
                    .flatMap((part) => isObject(part) && typeof part.text === 'string' ? [part.text] : [])
                    .join('\n')
                : block.content
            parts.push(formatToolResultSnippet(rawContent, Boolean(block.is_error)))
        }
    }
    return parts
}

export function formatStoredMessageForHandoff(
    message: StoredMessage,
    options: { includeToolSummary: boolean }
): HandoffEntry | null {
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    if (!record) return null

    if (record.role === 'user') {
        // Queued or future-scheduled messages have not been delivered to the agent yet.
        if (message.invokedAt === null) return null
        return extractUserEntry(record.content)
    }

    if (record.role !== 'agent' && record.role !== 'assistant') {
        return null
    }

    const content = record.content
    if (!isObject(content) || typeof content.type !== 'string') {
        if (typeof content === 'string' && content.trim()) {
            return { role: 'assistant', text: stripNotifySummaryFooter(content).trim() }
        }
        return null
    }

    if (content.type === 'output') {
        const data = isObject(content.data) ? content.data : null
        if (!data || typeof data.type !== 'string') return null
        if (data.isMeta === true || data.isCompactSummary === true) return null
        if (!isClaudeChatVisibleMessage({ type: data.type, subtype: data.subtype })) return null

        if (data.type === 'assistant') {
            if (typeof data.error === 'string') {
                return { role: 'assistant', text: `- Error: ${truncateInline(data.error, MAX_TOOL_RESULT_CHARS)}` }
            }
            const inner = isObject(data.message) ? data.message : null
            const blocks = Array.isArray(inner?.content) ? inner.content : null
            if (!blocks) return null
            const parts = extractClaudeAssistantBlocks(blocks, options.includeToolSummary)
            return parts.length > 0 ? { role: 'assistant', text: parts.join('\n') } : null
        }

        if (data.type === 'user') {
            const inner = isObject(data.message) ? data.message : null
            const parts = extractClaudeUserOutputBlocks(inner?.content, options.includeToolSummary)
            return parts.length > 0 ? { role: 'assistant', text: parts.join('\n') } : null
        }

        if (data.type === 'summary' && typeof data.summary === 'string' && data.summary.trim()) {
            return { role: 'assistant', text: `> Summary: ${data.summary.trim()}` }
        }

        if (data.type === 'agy_message' && typeof data.content === 'string') {
            const text = stripNotifySummaryFooter(data.content).trim()
            return text ? { role: 'assistant', text } : null
        }

        if (data.type === 'agy_tool_action' && options.includeToolSummary) {
            const name = (typeof data.toolName === 'string' && data.toolName.trim())
                || (typeof data.name === 'string' && data.name.trim())
                || 'Tool'
            const inputSnippet = formatToolInputSnippet(data.input)
            const resultText = typeof data.content === 'string' ? truncateInline(data.content, MAX_TOOL_RESULT_CHARS) : ''
            const lines = [`- Tool: ${name}${inputSnippet}`]
            if (resultText) {
                lines.push(`- Tool result: ${resultText}`)
            }
            return { role: 'assistant', text: lines.join('\n') }
        }

        return null
    }

    if (content.type === AGENT_MESSAGE_PAYLOAD_TYPE) {
        const data = isObject(content.data) ? content.data : null
        if (!data || typeof data.type !== 'string') return null

        if (data.type === 'message' && typeof data.message === 'string') {
            const text = stripNotifySummaryFooter(data.message).trim()
            if (!text) return null
            const streamId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : undefined
            return { role: 'assistant', text, streamId }
        }

        if (data.type === 'tool-call' && options.includeToolSummary) {
            const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'Tool'
            return { role: 'assistant', text: `- Tool: ${name}${formatToolInputSnippet(data.input)}` }
        }

        if (data.type === 'tool-call-result' && options.includeToolSummary) {
            return { role: 'assistant', text: formatToolResultSnippet(data.output, Boolean(data.is_error)) }
        }

        if (data.type === 'compact-summary' && typeof data.summary === 'string' && data.summary.trim()) {
            return { role: 'assistant', text: `> Summary: ${data.summary.trim()}` }
        }

        if (data.type === 'error' && typeof data.message === 'string' && data.message.trim()) {
            return { role: 'assistant', text: `- Error: ${truncateInline(data.message, MAX_TOOL_RESULT_CHARS)}` }
        }

        return null
    }

    return null
}

function resolveSourceTitle(session: Session, directory: string): string {
    const name = session.metadata?.name?.trim()
    if (name) return name
    const summary = session.metadata?.summary?.text?.trim()
    if (summary) return summary
    const parts = directory.split(/[\\/]/).filter(Boolean)
    return parts.at(-1) ?? session.id.slice(0, 8)
}

export function buildHandoffSessionTitle(sourceTitle: string, targetAgent: AgentFlavor): string {
    const targetLabel = getFlavorLabel(targetAgent)
    // Collapse chained handoffs ("Fix auth → Codex" → "Fix auth → Claude")
    // rather than stacking arrows indefinitely.
    const stripped = sourceTitle.trim().replace(/\s*→\s*[^→]+$/, '').trim()
    const base = stripped || sourceTitle.trim()
    if (!base) return targetLabel
    const suffix = ` → ${targetLabel}`
    const maxBase = Math.max(1, MAX_HANDOFF_TITLE_CHARS - suffix.length)
    const clippedBase = base.length > maxBase ? `${base.slice(0, maxBase - 1)}…` : base
    return `${clippedBase}${suffix}`
}

function renderGroupedTranscript(entries: readonly HandoffEntry[]): string {
    const sections: string[] = []
    let currentRole: 'user' | 'assistant' | null = null
    let currentParts: string[] = []

    const flush = () => {
        if (!currentRole || currentParts.length === 0) return
        const heading = currentRole === 'user' ? '### User' : '### Assistant'
        sections.push(`${heading}\n\n${currentParts.join('\n\n')}`)
        currentRole = null
        currentParts = []
    }

    for (const entry of entries) {
        if (entry.role !== currentRole) {
            flush()
            currentRole = entry.role
        }
        currentParts.push(entry.text)
    }
    flush()
    return sections.join('\n\n')
}

function fitEntriesToBudget(
    entries: readonly HandoffEntry[],
    maxChars: number
): { transcript: string; includedCount: number; truncated: boolean } {
    if (entries.length === 0) {
        return { transcript: '_No prior messages in the source session._', includedCount: 0, truncated: false }
    }

    const full = renderGroupedTranscript(entries)
    if (full.length <= maxChars) {
        return { transcript: full, includedCount: entries.length, truncated: false }
    }

    // Preserve the opening user turn (original goal) when it fits a small slice
    // of the budget, then pack as many recent entries from the tail as fit.
    const firstUserIndex = entries.findIndex((entry) => entry.role === 'user')
    const openingCap = Math.max(MIN_OPENING_USER_BUDGET_CHARS, Math.floor(maxChars * OPENING_USER_BUDGET_RATIO))
    let openingEntry: HandoffEntry | null = null
    let openingIndex = -1
    if (firstUserIndex >= 0 && firstUserIndex < entries.length - 1) {
        const candidate = entries[firstUserIndex]!
        openingEntry = candidate.text.length <= openingCap
            ? candidate
            : { role: 'user', text: truncateBlock(candidate.text, openingCap) }
        openingIndex = firstUserIndex
    }

    const markerReserve = 80
    const openingRendered = openingEntry ? renderGroupedTranscript([openingEntry]) : ''
    const tailBudget = Math.max(
        500,
        maxChars - (openingRendered ? openingRendered.length + markerReserve : markerReserve)
    )

    const tailEntries: HandoffEntry[] = []
    let tailStart = entries.length
    for (let idx = entries.length - 1; idx > openingIndex; idx -= 1) {
        const candidate = [entries[idx]!, ...tailEntries]
        const rendered = renderGroupedTranscript(candidate)
        if (rendered.length <= tailBudget) {
            tailEntries.unshift(entries[idx]!)
            tailStart = idx
        } else if (tailEntries.length === 0) {
            // Even the latest single entry exceeds the tail budget: clip it so
            // the new agent still sees the most recent turn.
            const latest = entries[idx]!
            const clippedLength = Math.max(200, tailBudget - 32)
            tailEntries.push({
                role: latest.role,
                text: truncateBlock(latest.text, clippedLength)
            })
            tailStart = idx
            break
        } else {
            break
        }
    }

    const omittedBeforeOpening = openingIndex > 0 ? openingIndex : 0
    const omittedMiddle = Math.max(0, tailStart - (openingIndex >= 0 ? openingIndex + 1 : 0))
    const omittedTotal = omittedBeforeOpening + omittedMiddle
    const includedCount = (openingEntry ? 1 : 0) + tailEntries.length

    const parts: string[] = []
    if (openingEntry) {
        parts.push(openingRendered)
    }
    if (omittedTotal > 0) {
        parts.push(`_[… ${omittedTotal} earlier message${omittedTotal === 1 ? '' : 's'} omitted to fit context budget …]_`)
    }
    if (tailEntries.length > 0) {
        parts.push(renderGroupedTranscript(tailEntries))
    }

    return {
        transcript: parts.join('\n\n'),
        includedCount,
        truncated: true
    }
}

function formatScratchlist(entries: readonly StoredScratchlistEntry[]): string | null {
    if (entries.length === 0) return null
    const sorted = entries.slice().sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0
    })
    const blocks = sorted
        .map((entry, idx) => {
            const text = entry.text.trim()
            const attachments = formatAttachments(entry.attachments)
            if (!text && !attachments) return null
            return `### Note ${idx + 1}\n\n${`${text}${attachments}`.trim()}`
        })
        .filter((block): block is string => block !== null)
    if (blocks.length === 0) return null
    return `## Scratchlist notes\n\n${blocks.join('\n\n')}`
}

export function buildSessionHandoffPrompt(input: BuildSessionHandoffPromptInput): BuiltSessionHandoffPrompt {
    const includeToolSummary = input.includeToolSummary !== false
    const includeScratchlist = input.includeScratchlist !== false
    const rawBudget = input.maxTranscriptChars ?? DEFAULT_HANDOFF_MAX_TRANSCRIPT_CHARS
    const maxTranscriptChars = Math.min(
        MAX_HANDOFF_MAX_TRANSCRIPT_CHARS,
        Math.max(MIN_HANDOFF_MAX_TRANSCRIPT_CHARS, rawBudget)
    )

    const ordered = input.messages.slice().sort((a, b) => {
        const aAt = a.invokedAt ?? a.createdAt
        const bAt = b.invokedAt ?? b.createdAt
        return aAt !== bAt ? aAt - bAt : a.seq - b.seq
    })

    const rawEntries: HandoffEntry[] = []
    const streamIndex = new Map<string, number>()
    for (const message of ordered) {
        const formatted = formatStoredMessageForHandoff(message, { includeToolSummary })
        if (!formatted) continue
        if (formatted.streamId) {
            const existingIndex = streamIndex.get(formatted.streamId)
            if (existingIndex !== undefined) {
                rawEntries[existingIndex] = formatted
                continue
            }
            streamIndex.set(formatted.streamId, rawEntries.length)
        }
        rawEntries.push(formatted)
    }

    const sourceTitle = resolveSourceTitle(input.session, input.directory)
    const title = buildHandoffSessionTitle(sourceTitle, input.targetAgent)
    const sourceFlavor = input.session.metadata?.flavor
        ? getFlavorLabel(input.session.metadata.flavor)
        : 'Unknown'
    const sourceModel = input.session.model?.trim()
    const previousAgentLine = sourceModel ? `${sourceFlavor} (${sourceModel})` : sourceFlavor
    const branch = input.session.metadata?.worktree?.branch?.trim()

    const { transcript, includedCount, truncated } = fitEntriesToBudget(rawEntries, maxTranscriptChars)

    const metaLines = [
        `- Title: ${sourceTitle}`,
        `- Source session: \`${input.session.id}\``,
        `- Previous agent: ${previousAgentLine}`,
        `- Working directory: \`${input.directory}\``
    ]
    if (branch) {
        metaLines.push(`- Git branch: \`${branch}\``)
    }

    const sections: string[] = [
        'You are taking over an existing conversation handed off from another agent session.',
        `## Previous session\n\n${metaLines.join('\n')}`
    ]

    if (includeScratchlist && input.scratchlist && input.scratchlist.length > 0) {
        const scratchSection = formatScratchlist(input.scratchlist)
        if (scratchSection) {
            sections.push(scratchSection)
        }
    }

    const countNote = rawEntries.length > 0
        ? ` (${includedCount} of ${rawEntries.length} messages)`
        : ''
    sections.push(`## Conversation transcript${countNote}\n\n${transcript}`)

    const customInstruction = input.instruction?.trim()
    if (customInstruction) {
        sections.push(
            '## Hand-off instructions\n\n'
            + 'Review the conversation history and current workspace state above, then seamlessly take over from where the previous agent left off.\n\n'
            + `### User instruction\n\n${customInstruction}`
        )
    } else {
        sections.push(
            '## Hand-off instructions\n\n'
            + 'Review the conversation history and current workspace state above, then seamlessly take over from where the previous agent left off. '
            + 'Briefly confirm your understanding of the current state (what has been done and what remains) and proceed with any unfinished work or ask how to continue.'
        )
    }

    return {
        prompt: sections.join('\n\n'),
        title,
        includedMessages: includedCount,
        totalMessages: rawEntries.length,
        truncated
    }
}
