import { describe, expect, it } from 'vitest'
import {
    buildPilotHandoffInstruction,
    isPilotHandoffEnabled,
    withPilotHandoffInstruction
} from './handoffInstruction'

describe('pilot handoff instruction', () => {
    it('stays off unless DUGONG_PILOT_HANDOFF is explicitly enabled', () => {
        expect(isPilotHandoffEnabled({})).toBe(false)
        expect(isPilotHandoffEnabled({ DUGONG_PILOT_HANDOFF: '0' })).toBe(false)
        expect(isPilotHandoffEnabled({ DUGONG_PILOT_HANDOFF: 'false' })).toBe(false)
        expect(isPilotHandoffEnabled({ DUGONG_PILOT_HANDOFF: '1' })).toBe(true)
        expect(isPilotHandoffEnabled({ DUGONG_PILOT_HANDOFF: 'true' })).toBe(true)
    })

    it('appends the concise tool-named hint only when enabled', () => {
        expect(withPilotHandoffInstruction('Base prompt', 'mcp__dugong__submit_handoff', {})).toBe('Base prompt')
        const enabled = withPilotHandoffInstruction('Base prompt', 'mcp__dugong__submit_handoff', {
            DUGONG_PILOT_HANDOFF: '1'
        })
        expect(enabled).toContain('Base prompt')
        expect(enabled).toContain(buildPilotHandoffInstruction('mcp__dugong__submit_handoff'))
        expect(enabled).toContain('mcp__dugong__submit_handoff')
        expect(enabled).toContain('mcp__dugong__report_progress')
        expect(enabled).toContain('Skip it for plain Q&A turns')
    })
})
