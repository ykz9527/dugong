import { describe, expect, it } from 'bun:test'
import {
    GARDENER_CHECK_KINDS,
    GardenerCreateConfigRequestSchema,
    GardenerFindingSchema,
    GardenerReportSchema,
    defaultGardenerName
} from './gardener'

describe('gardener shared contract', () => {
    it('derives repo display name from workdir', () => {
        expect(defaultGardenerName('/home/kzz/dugong/')).toBe('dugong')
        expect(defaultGardenerName('/srv/work/cokep-platform')).toBe('cokep-platform')
    })

    it('includes gui_regression in check kinds and defaults screenshots for legacy reports', () => {
        expect(GARDENER_CHECK_KINDS).toEqual([
            'ast_grep',
            'docs',
            'worktrees',
            'lessons',
            'stale_tasks',
            'gui_regression',
            'test_hygiene'
        ])

        const legacyFinding = GardenerFindingSchema.parse({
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
        })
        expect(legacyFinding.screenshots).toEqual([])
    })

    it('validates create config bounds and report shape including gui_regression screenshots', () => {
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

        const parsedReport = GardenerReportSchema.parse({
            id: 'r-1',
            configId: 'c-1',
            workdir: '/home/kzz/dugong',
            status: 'ok',
            summary: '2 finding(s) (+2 new, -0 resolved)',
            totalFindings: 2,
            newFindings: 2,
            resolvedFindings: 0,
            checks: [
                { check: 'docs', status: 'issues', count: 1, detail: null },
                { check: 'gui_regression', status: 'issues', count: 1, detail: 'target: dugong' }
            ],
            findings: [
                {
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
                },
                {
                    key: 'gui_regression:dugong:M02-01.spec.ts:create-task',
                    check: 'gui_regression',
                    severity: 'error',
                    trend: 'new',
                    title: 'M02-01.spec.ts: Create task and start session',
                    detail: 'Expected heading to be visible',
                    count: 1,
                    samples: ['M02-01.spec.ts:42'],
                    screenshots: [{ label: 'screenshot', path: '/tmp/reports/test-failed-1.png' }],
                    spawnedTaskId: null,
                    spawnedSessionId: null
                }
            ],
            createdAt: 1_700_000_000_000
        })
        expect(parsedReport.findings[0]?.screenshots).toEqual([])
        expect(parsedReport.findings[1]?.screenshots).toEqual([
            { label: 'screenshot', path: '/tmp/reports/test-failed-1.png' }
        ])
    })
})
