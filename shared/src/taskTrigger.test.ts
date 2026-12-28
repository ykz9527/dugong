import { describe, expect, it } from 'bun:test'
import {
    TaskTriggerCreateRequestSchema,
    defaultTriggerName,
    normalizeTriggerRepoUrl
} from './taskTrigger'

describe('normalizeTriggerRepoUrl', () => {
    it('normalizes shorthand owner/repo, HTTPS, and SSH URLs', () => {
        expect(normalizeTriggerRepoUrl('ykz9527/dugong')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeTriggerRepoUrl('https://github.com/ykz9527/dugong.git/')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeTriggerRepoUrl('git@github.com:ykz9527/dugong.git')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeTriggerRepoUrl('https://ghe.corp.local/team/app')).toEqual({
            repoUrl: 'https://ghe.corp.local/team/app',
            host: 'ghe.corp.local',
            owner: 'team',
            repo: 'app',
            displaySlug: 'ghe.corp.local/team/app'
        })
    })

    it('rejects local paths, empty inputs, and malformed URLs', () => {
        expect(normalizeTriggerRepoUrl('')).toBeNull()
        expect(normalizeTriggerRepoUrl('/home/kzz/dugong')).toBeNull()
        expect(normalizeTriggerRepoUrl('~/dugong')).toBeNull()
        expect(normalizeTriggerRepoUrl('only-one-segment')).toBeNull()
        expect(normalizeTriggerRepoUrl('https://github.com/owner/repo/issues/1')).toBeNull()
        expect(normalizeTriggerRepoUrl('../evil')).toBeNull()
    })
})

describe('defaultTriggerName and schemas', () => {
    it('formats concise default names for both trigger kinds', () => {
        expect(defaultTriggerName({ repoSlug: 'ykz9527/dugong', kind: 'github_issue_label', label: 'auto-fix' }))
            .toBe('ykz9527/dugong · #auto-fix')
        expect(defaultTriggerName({ repoSlug: 'ykz9527/dugong', kind: 'github_ci_failure', branch: 'main' }))
            .toBe('ykz9527/dugong · CI (main)')
    })

    it('validates create request bounds', () => {
        const ok = TaskTriggerCreateRequestSchema.safeParse({
            workspaceUserId: 'u-1',
            kind: 'github_issue_label',
            repoUrl: 'ykz9527/dugong',
            label: 'dugong',
            workdir: '/home/kzz/dugong'
        })
        expect(ok.success).toBe(true)

        const withoutRepo = TaskTriggerCreateRequestSchema.safeParse({
            workspaceUserId: 'u-1',
            kind: 'github_ci_failure',
            workdir: '/home/kzz/dugong'
        })
        expect(withoutRepo.success).toBe(true)

        const tooFast = TaskTriggerCreateRequestSchema.safeParse({
            workspaceUserId: 'u-1',
            kind: 'github_issue_label',
            repoUrl: 'ykz9527/dugong',
            workdir: '/home/kzz/dugong',
            pollIntervalSec: 5
        })
        expect(tooFast.success).toBe(false)
    })
})
