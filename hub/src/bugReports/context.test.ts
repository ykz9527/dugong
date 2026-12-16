import { describe, expect, it } from 'bun:test'
import type { StoredMessage } from '../store'
import { describeMessage } from './context'

const message: StoredMessage = {
    id: 'm-1',
    sessionId: 's-1',
    seq: 7,
    createdAt: 1_000,
    localId: null,
    invokedAt: null,
    scheduledAt: null,
    content: {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    content: [
                        { type: 'text', text: 'private plan for the release' },
                        { type: 'tool_use', name: 'Bash', input: { command: 'cat ~/.ssh/id_ed25519' } },
                        { type: 'tool_result', is_error: true, content: 'permission denied' }
                    ]
                }
            }
        }
    }
}

describe('describeMessage', () => {
    it('keeps the shape of a message without its text by default', () => {
        const shape = describeMessage(message, false)
        expect(shape.role).toBe('agent')
        expect(shape.tools).toEqual(['Bash'])
        expect(shape.types).toEqual(expect.arrayContaining(['output', 'tool_use', 'tool_result']))
        expect(shape.error).toBe(true)
        expect(shape.chars).toBeGreaterThan(0)
        expect(shape.body).toBeUndefined()
        expect(JSON.stringify(shape)).not.toContain('private plan')
        expect(JSON.stringify(shape)).not.toContain('id_ed25519')
    })

    it('attaches the text only when asked', () => {
        expect(describeMessage(message, true).body).toContain('private plan')
    })
})
