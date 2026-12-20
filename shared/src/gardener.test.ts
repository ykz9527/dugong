import { describe, expect, it } from 'bun:test'
import {
    GardenerCreateConfigRequestSchema,
    GardenerReportSchema,
    defaultGardenerName
} from './gardener'

describe('gardener shared contract', () => {
    it('derives repo display name from workdir', () => {
        expect(defaultGardenerName('/home/kzz/dugong/')).toBe('dugong')
        expect(defaultGardenerName('/srv/work/cokep-platform')).toBe('cokep-platform')
    })

    it('validates create config bounds and report shape', () => {
        expect(GardenerCreateConfigRequestSchema.safeParse({
            workspaceUserId: 'u-1',
            workdir: '/home/kzz/dugong',
            cadenceDays: 7
        }).success).toBe(true)

        expect(GardenerCreateConfigRequestSchema.safeParse({
            workspaceUserId: 'u-1',
            workdir: '/home/kzz/dugong',
            cadenceDays: 0
        }).success).toBe(false)

        expect(GardenerReportSchema.safeParse({
            id: 'r-1',
            configId: 'c-1',
            workdir: '/home/kzz/dugong',
            status: 'ok',
            summary: '1 finding (+1 new, 0 resolved)',
            totalFindings: 1,
            newFindings: 1,
            resolvedFindings: 0,
            checks: [{ check: 'docs', status: 'issues', count: 1, detail: null }],
            findings: [{
                key: 'docs:broken-links',
                check: 'docs',
                severity: 'warning',
                trend: 'new',
                title: 'Broken markdown links',
                detail: '1 broken link in README.md',
                count: 1,
                samples: ['README.md -> missing.md'],
                spawnedTaskId: null,
                spawnedSessionId: null
            }],
            createdAt: 1_700_000_000_000
        }).success).toBe(true)
    })
})
