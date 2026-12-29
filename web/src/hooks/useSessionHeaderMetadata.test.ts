import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SESSION_HEADER_METADATA, parseSessionHeaderMetadata } from './useSessionHeaderMetadata'

describe('parseSessionHeaderMetadata', () => {
    beforeEach(() => localStorage.clear())

    it('hides engineering metadata by default while keeping label formatting enabled', () => {
        expect(parseSessionHeaderMetadata(null)).toEqual(DEFAULT_SESSION_HEADER_METADATA)
        expect(DEFAULT_SESSION_HEADER_METADATA).toMatchObject({
            showLabels: true,
            agent: false,
            model: false,
            reasoning: false,
            fastMode: false,
            machine: false,
            lastActive: false,
            createdAt: false,
            updatedAt: false,
            worktree: false,
        })
    })

    it('merges stored booleans with defaults for forward compatibility', () => {
        expect(parseSessionHeaderMetadata(JSON.stringify({ showLabels: false, reasoning: true, createdAt: true, model: 'nope' }))).toEqual({
            ...DEFAULT_SESSION_HEADER_METADATA,
            showLabels: false,
            reasoning: true,
            createdAt: true,
        })
    })

    it('ignores invalid stored values', () => {
        expect(parseSessionHeaderMetadata('{')).toEqual(DEFAULT_SESSION_HEADER_METADATA)
        expect(parseSessionHeaderMetadata('[]')).toEqual(DEFAULT_SESSION_HEADER_METADATA)
    })
})
