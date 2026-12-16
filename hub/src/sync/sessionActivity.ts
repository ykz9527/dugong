import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol'

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function hasHumanTextContent(content: unknown): boolean {
    if (typeof content === 'string') {
        return content.trim().length > 0
    }

    if (Array.isArray(content)) {
        return content.some((block) => {
            const record = asRecord(block)
            return record?.type === 'text'
                && typeof record.text === 'string'
                && record.text.trim().length > 0
        })
    }

    const record = asRecord(content)
    return record?.type === 'text'
        && typeof record.text === 'string'
        && record.text.trim().length > 0
}

export function shouldRecordSessionActivity(content: unknown): boolean {
    const message = unwrapRoleWrappedRecordEnvelope(content)
    if (!message) {
        return false
    }

    // The hub's own feedback (dugong 2.0) rides as a user message so the agent
    // acts on it, but nobody typed it: it must not reopen a card in `done`.
    if (isAutomationMeta(message.meta)) return false

    return message.role === 'user' && hasHumanTextContent(message.content)
}

function isAutomationMeta(meta: unknown): boolean {
    return asRecord(meta)?.sentFrom === 'automation'
}
