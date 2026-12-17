import { describe, expect, it } from 'bun:test'
import {
    buildAutoReviewPrompt,
    DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR,
    FALLBACK_AGY_REVIEW_MODEL,
    numberDiffLines,
    parseAutoReview,
    readAutoReviewConfig,
    reviewModelFor,
    reviewTargetsFor
} from './taskAutoReviewPrompt'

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

    it('selects a cross-family reviewer first with a non-identical fallback', () => {
        expect(reviewTargetsFor({ flavor: 'claude' })).toEqual([
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy },
            { flavor: 'claude', model: 'sonnet' }
        ])
        expect(reviewTargetsFor({ flavor: 'claude', model: 'sonnet' })).toEqual([
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy },
            { flavor: 'claude', model: 'opus' }
        ])
        expect(reviewTargetsFor({ flavor: 'agy', model: 'claude-opus-5-5-high' })).toEqual([
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy },
            { flavor: 'claude', model: 'sonnet' }
        ])
        expect(reviewTargetsFor({ flavor: 'cursor', model: 'claude-sonnet-4' })).toEqual([
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy },
            { flavor: 'claude', model: 'opus' }
        ])
        expect(reviewTargetsFor({ flavor: 'agy' })).toEqual([
            { flavor: 'claude', model: 'opus' },
            { flavor: 'agy', model: FALLBACK_AGY_REVIEW_MODEL }
        ])
        expect(reviewTargetsFor({ flavor: 'agy', model: 'gemini-4-carbon-high' })).toEqual([
            { flavor: 'claude', model: 'opus' },
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy }
        ])
        expect(reviewTargetsFor({ flavor: 'codex' })).toEqual([
            { flavor: 'claude', model: 'opus' },
            { flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy }
        ])
    })

    it('honors explicit flavor/model overrides without silent cross-flavor fallback', () => {
        expect(reviewTargetsFor({ flavor: 'claude' }, 'haiku')).toEqual([{ flavor: 'claude', model: 'haiku' }])
        expect(reviewTargetsFor({ flavor: 'claude' }, 'gemini-4-neon-xhigh')).toEqual([{ flavor: 'agy', model: 'gemini-4-neon-xhigh' }])
        expect(reviewTargetsFor({ flavor: 'claude' }, { flavor: 'claude' })).toEqual([{ flavor: 'claude', model: 'sonnet' }])
        expect(reviewTargetsFor({ flavor: 'agy', model: 'gemini-4-neon-high' }, { flavor: 'agy' })).toEqual([{ flavor: 'agy', model: FALLBACK_AGY_REVIEW_MODEL }])
        // Guard incompatible flavor + model pairings.
        expect(reviewTargetsFor({ flavor: 'codex' }, { flavor: 'agy', model: 'opus' })).toEqual([{ flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy }])
        expect(reviewTargetsFor({ flavor: 'codex' }, { flavor: 'claude', model: 'gemini-4-neon-high' })).toEqual([{ flavor: 'claude', model: 'opus' }])
        expect(reviewModelFor({ flavor: 'codex' })).toBe('opus')
        expect(reviewModelFor({ flavor: 'claude' })).toBe(DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy)
        expect(reviewModelFor({ flavor: 'claude' }, 'haiku')).toBe('haiku')
    })

    it('reads auto-review env config and guards invalid flavor/model pairings', () => {
        const warnings: string[] = []
        expect(readAutoReviewConfig({}, (m) => warnings.push(m))).toEqual({
            machineId: null,
            flavorOverride: undefined,
            modelOverride: undefined
        })
        expect(readAutoReviewConfig({
            DUGONG_AUTO_REVIEW_FLAVOR: 'agy',
            DUGONG_AUTO_REVIEW_MODEL: 'gemini-4-neon-xhigh',
            DUGONG_AUTO_REVIEW_MACHINE: 'box-1'
        }, (m) => warnings.push(m))).toEqual({
            machineId: 'box-1',
            flavorOverride: 'agy',
            modelOverride: 'gemini-4-neon-xhigh'
        })
        expect(warnings).toHaveLength(0)

        expect(readAutoReviewConfig({
            DUGONG_AUTO_REVIEW_FLAVOR: 'agy',
            DUGONG_AUTO_REVIEW_MODEL: 'opus'
        }, (m) => warnings.push(m))).toEqual({
            machineId: null,
            flavorOverride: 'agy',
            modelOverride: undefined
        })
        expect(readAutoReviewConfig({
            DUGONG_AUTO_REVIEW_FLAVOR: 'unknown',
            DUGONG_AUTO_REVIEW_MODEL: 'sonnet'
        }, (m) => warnings.push(m))).toEqual({
            machineId: null,
            flavorOverride: undefined,
            modelOverride: 'sonnet'
        })
        expect(warnings).toHaveLength(2)
    })
})
