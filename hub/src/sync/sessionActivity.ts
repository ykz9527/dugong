import { ASSISTANT_CURATE_MARKER, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol'

const SYSTEM_INJECTION_PREFIXES = [
    '<task-notification>',
    '<command-name>',
    '<local-command-caveat>',
    '<system-reminder>'
] as const

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function extractHumanText(content: unknown): string | null {
    if (typeof content === 'string') {
        const trimmed = content.trim()
        return trimmed.length > 0 ? trimmed : null
    }

    if (Array.isArray(content)) {
        const parts: string[] = []
        for (const block of content) {
            const record = asRecord(block)
            if (record?.type === 'text' && typeof record.text === 'string' && record.text.trim().length > 0) {
                parts.push(record.text.trim())
            }
        }
        return parts.length > 0 ? parts.join('\n') : null
    }

    const record = asRecord(content)
    if (record?.type === 'text' && typeof record.text === 'string') {
        const trimmed = record.text.trim()
        return trimmed.length > 0 ? trimmed : null
    }
    return null
}

function hasAttachments(content: unknown): boolean {
    const record = asRecord(content)
    return Array.isArray(record?.attachments) && record.attachments.length > 0
}

function hasHumanPayload(content: unknown): boolean {
    return extractHumanText(content) !== null || hasAttachments(content)
}

function isInternalFlagged(record: Record<string, unknown> | null): boolean {
    if (!record) return false
    return record.isMeta === true
        || record.isCompactSummary === true
        || record.isSidechain === true
}

function isSystemOrCompactionText(text: string): boolean {
    if (text.startsWith(ASSISTANT_CURATE_MARKER)) return true
    for (const prefix of SYSTEM_INJECTION_PREFIXES) {
        if (text.startsWith(prefix)) return true
    }
    if (/^\/compact(?:\s|$)/i.test(text)) return true
    return false
}

export function shouldRecordSessionActivity(content: unknown): boolean {
    const message = unwrapRoleWrappedRecordEnvelope(content)
    if (!message) {
        return false
    }

    // The hub's own feedback (dugong 2.0) rides as a user message so the agent
    // acts on it, but nobody typed it: it must not reopen a card in `done`.
    if (isAutomationMeta(message.meta)) return false

    return message.role === 'user' && hasHumanPayload(message.content)
}

/**
 * Whether an incoming message is a genuine human turn that moves the
 * conversation past an open (`decision === null`) task handoff.
 *
 * Excludes agent output, hub automation feedback, explicit handoff rejections
 * (handled by the reject route itself so the `rejected` decision + reason win),
 * CLI transcript echoes of already-handled hub prompts, compaction commands,
 * and internal/system-injected notices.
 */
export function shouldSupersedePendingHandoff(content: unknown): boolean {
    if (isInternalFlagged(asRecord(content))) return false
    const message = unwrapRoleWrappedRecordEnvelope(content)
    if (!message || message.role !== 'user') return false

    const meta = asRecord(message.meta)
    if (meta?.sentFrom === 'automation') return false
    if (meta?.handoffAction === 'reject') return false
    if (meta?.isTranscriptEcho === true) return false
    if (isInternalFlagged(meta)) return false

    const withAttachments = hasAttachments(message.content)
    const text = extractHumanText(message.content)
    if (!text && !withAttachments) return false
    if (!withAttachments && text && isSystemOrCompactionText(text)) return false
    return true
}

function isAutomationMeta(meta: unknown): boolean {
    return asRecord(meta)?.sentFrom === 'automation'
}
