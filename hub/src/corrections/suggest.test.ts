import { describe, expect, it } from 'bun:test'
import {
    buildCorrectionClassifierPrompt,
    buildCorrectionTaskPrompt,
    buildFallbackCorrectionSuggestion,
    parseCorrectionSuggestion,
    suggestCorrection
} from './suggest'

describe('correction classifier helpers', () => {
    it('wraps correction text and context in untrusted tags', () => {
        const prompt = buildCorrectionClassifierPrompt({
            messageText: '别在组件里写 rgba，颜色只从 DESIGN.md 取。',
            context: [{ role: 'agent', text: 'Added rgba(0,0,0,0.2) border.' }],
            workdir: '/home/kzz/dugong',
            taskTitle: 'Polish banner'
        })
        expect(prompt.startsWith('<untrusted-correction>')).toBe(true)
        expect(prompt).toContain('Task: Polish banner')
        expect(prompt).toContain('Workdir: /home/kzz/dugong')
        expect(prompt).toContain('Added rgba(0,0,0,0.2) border.')
        expect(prompt).toContain('别在组件里写 rgba')
    })

    it('parses fenced model JSON and normalizes single-line fields', () => {
        const parsed = parseCorrectionSuggestion([
            '```json',
            JSON.stringify({
                target: 'LINT',
                reason: 'Hardcoded rgba literals are syntactically checkable.',
                title: 'Ban rgba literals\nin web components',
                description: 'Use DESIGN.md CSS tokens instead of rgba.',
                content: 'Forbid rgba() color literals in web/src/components via an ast-grep rule.'
            }),
            '```'
        ].join('\n'), 'gemini-4-carbon-low')
        expect(parsed).toEqual({
            target: 'lint',
            reason: 'Hardcoded rgba literals are syntactically checkable.',
            title: 'Ban rgba literals in web components',
            description: 'Use DESIGN.md CSS tokens instead of rgba.',
            content: 'Forbid rgba() color literals in web/src/components via an ast-grep rule.',
            source: 'model',
            model: 'gemini-4-carbon-low'
        })
        expect(parseCorrectionSuggestion('not json', 'm')).toBeNull()
        expect(parseCorrectionSuggestion('{"target":"bogus","title":"a","description":"b","content":"c"}', 'm')).toBeNull()
    })

    it('builds sensible heuristic fallbacks across tiers', () => {
        expect(buildFallbackCorrectionSuggestion('别写死 rgba 颜色').target).toBe('lint')
        expect(buildFallbackCorrectionSuggestion('把部署流程写成 skill').target).toBe('skill')
        expect(buildFallbackCorrectionSuggestion('更新 AGENTS.md 规范，不要碰线上').target).toBe('rule')
        expect(buildFallbackCorrectionSuggestion('回复时先给结论再讲理由').target).toBe('memory')
    })

    it('uses the first healthy lightweight model and falls back cleanly on timeout or failure', async () => {
        const calls: string[] = []
        const fromFallbackModel = await suggestCorrection({
            messageText: '不要用 pkill 杀进程',
            complete: async ({ flavor, model }) => {
                calls.push(`${flavor}/${model}`)
                if (flavor === 'agy') throw new Error('agy missing')
                return JSON.stringify({
                    target: 'lint',
                    reason: 'pkill invocation can be caught statically',
                    title: 'Forbid unscoped pkill',
                    description: 'Stop processes by PID rather than pkill.',
                    content: 'Add an ast-grep rule blocking pkill -f calls.'
                })
            }
        })
        expect(calls).toEqual(['agy/gemini-4-carbon-low', 'claude/haiku'])
        expect(fromFallbackModel.source).toBe('model')
        expect(fromFallbackModel.model).toBe('haiku')
        expect(fromFallbackModel.target).toBe('lint')

        const timedOut = await suggestCorrection({
            messageText: '回复用简体中文',
            timeoutMs: 600,
            targets: [{ flavor: 'agy', model: 'gemini-4-carbon-low' }],
            complete: () => new Promise(() => {})
        })
        expect(timedOut.source).toBe('fallback')
        expect(timedOut.model).toBeNull()
        expect(timedOut.target).toBe('memory')
    })

    it('builds targeted backlog prompts for lint, rule, and skill cards', () => {
        const lintPrompt = buildCorrectionTaskPrompt({
            target: 'lint',
            title: 'Ban rgba literals',
            description: 'Use tokens instead of rgba.',
            content: 'Add an ast-grep rule for rgba() literals.',
            originalMessage: '别在组件里写 rgba',
            sessionId: 'sess-123'
        })
        expect(lintPrompt).toContain('rules/ast-grep/')
        expect(lintPrompt).toContain('Original user message:')
        expect(lintPrompt).toContain('/sessions/sess-123')

        const refinePrompt = buildCorrectionTaskPrompt({
            target: 'skill',
            title: 'Keep slide bullet points concise',
            description: 'Cap slide bullets at 3 per slide.',
            content: 'Update slide-review to reject slides with more than 3 bullets.',
            sessionId: 'sess-456',
            skillTarget: {
                repoName: 'deck-toolkit',
                existingSkill: {
                    name: 'slide-review',
                    relativePath: 'skills/slide-review/SKILL.md'
                }
            }
        })
        expect(refinePrompt).toContain('Refine existing skill "slide-review" in "deck-toolkit"')
        expect(refinePrompt).toContain('skills/slide-review/SKILL.md')
        expect(refinePrompt).toContain('pull request')
    })

    it('recommends refining existing synced skills, validates model picks, and matches invoked $skills on fallback', () => {
        const skillRepos = [{ id: 'repo-deck', name: 'deck-toolkit', scope: 'user' as const, writable: true }]
        const skills = [{
            name: 'slide-review',
            description: 'Review deck layout and density',
            repoId: 'repo-deck',
            repoName: 'deck-toolkit',
            source: 'personal' as const,
            relativePath: 'skills/slide-review/SKILL.md'
        }]

        const validModelPick = parseCorrectionSuggestion(
            JSON.stringify({
                target: 'skill',
                reason: 'Improves existing slide-review workflow',
                title: 'Limit slide bullet points',
                description: 'Max 3 bullets per slide.',
                content: 'Enforce <= 3 bullets per slide in slide-review.',
                skillAction: 'refine',
                skillName: 'slide-review',
                skillRepoId: 'repo-deck'
            }),
            'fast-model',
            { skills, skillRepos }
        )
        expect(validModelPick?.skillAction).toBe('refine')
        expect(validModelPick?.skillName).toBe('slide-review')
        expect(validModelPick?.skillRepoId).toBe('repo-deck')

        const hallucinatedPick = parseCorrectionSuggestion(
            JSON.stringify({
                target: 'skill',
                reason: 'Skill update',
                title: 'Update unknown skill',
                description: 'Unknown skill.',
                content: 'Body',
                skillAction: 'refine',
                skillName: 'nonexistent-skill',
                skillRepoId: 'repo-unknown'
            }),
            'fast-model',
            { skills, skillRepos }
        )
        expect(hallucinatedPick?.skillName).toBeUndefined()
        expect(hallucinatedPick?.skillRepoId).toBeUndefined()

        const fallbackFromInvoked = buildFallbackCorrectionSuggestion(
            '以后每页最多放 3 个要点，不要太密',
            { skills, skillRepos, invokedSkills: ['slide-review'] }
        )
        expect(fallbackFromInvoked.target).toBe('skill')
        expect(fallbackFromInvoked.skillAction).toBe('refine')
        expect(fallbackFromInvoked.skillName).toBe('slide-review')
        expect(fallbackFromInvoked.skillRepoId).toBe('repo-deck')
    })
})
