import { describe, expect, it } from 'vitest'
import {
    buildTaskMemoryInstruction,
    readTaskMemoryIndex,
    withTaskMemoryInstruction
} from './taskMemoryInstruction'

describe('taskMemoryInstruction', () => {
    it('stays a no-op when DUGONG_TASK_MEMORY_INDEX is unset or blank', () => {
        expect(readTaskMemoryIndex({})).toBeNull()
        expect(readTaskMemoryIndex({ DUGONG_TASK_MEMORY_INDEX: '   ' })).toBeNull()
        expect(withTaskMemoryInstruction('Base prompt', 'mcp__hapi__memory_read', {})).toBe('Base prompt')
    })

    it('appends the index with the agent-specific memory_read tool name when set', () => {
        const index = '- [repo] no-rgba — Never hardcode rgba colors'
        const out = withTaskMemoryInstruction('Base prompt', 'functions.hapi__memory_read', {
            DUGONG_TASK_MEMORY_INDEX: index
        })
        expect(out).toBe(`Base prompt\n\n${buildTaskMemoryInstruction(index, 'functions.hapi__memory_read')}`)
        expect(out).toContain('functions.hapi__memory_read')
        expect(out).toContain(index)
    })
})
