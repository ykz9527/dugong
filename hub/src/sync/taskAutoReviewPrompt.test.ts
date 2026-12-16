import { describe, expect, it } from 'bun:test'
import { buildAutoReviewPrompt, numberDiffLines, parseAutoReview, reviewModelFor } from './taskAutoReviewPrompt'

const DIFF = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1..2 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,3 @@ function f() {',
    ' keep',
    '-old',
    '+new',
    ' tail',
    'diff --git a/bun.lock b/bun.lock',
    '--- a/bun.lock',
    '+++ b/bun.lock',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    ''
].join('\n')

describe('auto review prompt', () => {
    it('numbers kept and added lines by their place in the new file', () => {
        const numbered = numberDiffLines(DIFF.split('diff --git a/bun.lock')[0])
        expect(numbered).toContain('   10  keep')
        expect(numbered).toContain('      -old')
        expect(numbered).toContain('   11 +new')
        expect(numbered).toContain('   12  tail')
    })

    it('wraps the PR as untrusted data and leaves lock files out', () => {
        const prompt = buildAutoReviewPrompt({ taskTitle: 'T', taskPrompt: 'do it', prTitle: 'P', diff: DIFF })
        expect(prompt.startsWith('<untrusted-pr>')).toBe(true)
        expect(prompt).toContain('src/a.ts')
        expect(prompt).not.toContain('bun.lock')
    })

    it('parses a fenced answer, clamps severities and lines', () => {
        const answer = parseAutoReview([
            '```json',
            JSON.stringify({
                summary: 'ok',
                findings: [
                    { severity: 'MAJOR', file: 'src/a.ts', line: 11, title: 'Bug', detail: 'breaks' },
                    { severity: 'nit', file: 'src/a.ts', line: 0, title: 'Name', detail: 'unclear' }
                ]
            }),
            '```'
        ].join('\n'))
        expect(answer?.findings).toEqual([
            { severity: 'major', file: 'src/a.ts', line: 11, title: 'Bug', detail: 'breaks' },
            { severity: 'minor', file: 'src/a.ts', line: null, title: 'Name', detail: 'unclear' }
        ])
        expect(parseAutoReview('no json here')).toBeNull()
        expect(parseAutoReview('{"summary": "fine", "findings": []}')?.findings).toEqual([])
    })

    it('never reviews with the model that wrote the code', () => {
        expect(reviewModelFor({ flavor: 'codex' })).toBe('opus')
        expect(reviewModelFor({ flavor: 'claude' })).toBe('sonnet')
        expect(reviewModelFor({ flavor: 'claude', model: 'claude-opus-5-5' })).toBe('sonnet')
        expect(reviewModelFor({ flavor: 'claude', model: 'sonnet' })).toBe('opus')
        expect(reviewModelFor({ flavor: 'claude' }, 'haiku')).toBe('haiku')
    })
})
