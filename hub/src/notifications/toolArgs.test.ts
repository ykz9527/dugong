import { describe, expect, it } from 'bun:test'
import { formatToolArgumentsCompact, formatToolArgumentsDetailed } from './toolArgs'

describe('toolArgs — task_create formatting', () => {
    it('formats Claude/agy mcp__dugong__task_create arguments cleanly', () => {
        const args = {
            prompt: 'Fix webhook retry backoff\nAdd unit tests',
            workdir: '/home/user/projects/demo',
            start: true
        }
        expect(formatToolArgumentsCompact('mcp__dugong__task_create', args))
            .toBe('Fix webhook retry backoff · .../projects/demo')
        expect(formatToolArgumentsDetailed('mcp__dugong__task_create', args))
            .toBe('Task: Fix webhook retry backoff\nDir: /home/user/projects/demo\nMode: start immediately')
    })

    it('formats Codex nested toolParams and backlog mode', () => {
        const args = {
            serverName: 'dugong',
            toolParams: {
                title: 'Prepare release',
                prompt: 'Draft changelog',
                workdir: '/home/user/demo',
                start: false
            }
        }
        expect(formatToolArgumentsCompact('task_create', args))
            .toBe('Prepare release · .../user/demo · backlog')
        expect(formatToolArgumentsDetailed('task_create', args))
            .toBe('Task: Prepare release\nDir: /home/user/demo\nMode: backlog')
    })
})
