import { describe, expect, it } from 'bun:test'
import {
    computeDiffBreakdown,
    isGeneratedCodePath,
    isTestCodePath
} from './diffBreakdown'
import { TaskPullRequestSchema } from './task'

describe('isGeneratedCodePath', () => {
    it('identifies lockfiles, generated directories, generated basenames, and fixtures', () => {
        const generatedPaths = [
            'bun.lock',
            'bun.lockb',
            'package-lock.json',
            'pnpm-lock.yaml',
            'yarn.lock',
            'Cargo.lock',
            'go.sum',
            'apps/web/poetry.lock',
            '__generated__/schema.ts',
            'web/dist/assets/app.js',
            'coverage/lcov.info',
            'node_modules/pkg/index.js',
            'vendor/lib/foo.go',
            'shared/fixtures/chat/tool-group-consecutive-reads.json',
            'shared\\fixtures\\catalogs\\modes.json',
            'src/__snapshots__/Button.test.tsx.snap',
            'src/api/client.generated.ts',
            'proto/service.pb.go',
            'proto/service_pb2_grpc.py',
            'pkg/api/zz_generated.deepcopy.go',
            'lib/models/user.freezed.dart',
            'public/bundle.min.js',
            'public/bundle.js.map',
            'src/components/Card.test.tsx.snap'
        ]

        for (const filePath of generatedPaths) {
            expect(isGeneratedCodePath(filePath)).toBe(true)
            expect(isTestCodePath(filePath)).toBe(false)
        }
    })

    it('does not misclassify authored source paths as generated', () => {
        const authoredPaths = [
            '',
            'src/generate.ts',
            'src/generator/index.ts',
            'build/release.ts',
            'bin/cli.ts',
            'src/snapshot.ts',
            'src/minify.ts',
            'src/pbkdf2.ts',
            'shared/src/diffBreakdown.ts',
            'web/scripts/fixtures/cases/toolGroups.ts'
        ]

        for (const filePath of authoredPaths) {
            expect(isGeneratedCodePath(filePath)).toBe(false)
        }
    })
})

describe('isTestCodePath', () => {
    it('identifies test files across common languages and directory conventions', () => {
        const testPaths = [
            'shared/src/diffBreakdown.test.ts',
            'web/src/components/Card.spec.tsx',
            'web/src/__tests__/App.tsx',
            'web/e2e/login.ts',
            'tests/integration/sync.ts',
            'hub\\tests\\smoke.ts',
            'pkg/handler_test.go',
            'spec/models/user_spec.rb',
            'python/test_parser.py',
            'python/conftest.py',
            'src/parser/tests.rs',
            'contracts/Token.t.sol',
            'src/main/AuthTest.java',
            'src/main/AuthSpec.kt'
        ]

        for (const filePath of testPaths) {
            expect(isTestCodePath(filePath)).toBe(true)
        }
    })

    it('avoids false positives on similarly named production files', () => {
        const sourcePaths = [
            'src/Contest.java',
            'src/Latest.kt',
            'specs/protocol.md',
            'src/testimonial.ts',
            'src/inspector.ts',
            'hub/src/gitHost/github.ts'
        ]

        for (const filePath of sourcePaths) {
            expect(isTestCodePath(filePath)).toBe(false)
            expect(isGeneratedCodePath(filePath)).toBe(false)
        }
    })
})

describe('computeDiffBreakdown', () => {
    it('aggregates source, tests, and generated counts with consistent totals', () => {
        const breakdown = computeDiffBreakdown([
            { path: 'shared/src/diffBreakdown.ts', added: 120, removed: 10 },
            { path: 'hub/src/gitHost/github.ts', added: 30, removed: 5 },
            { path: 'shared/src/diffBreakdown.test.ts', added: 80, removed: 12 },
            { path: 'web/src/__tests__/Banner.test.tsx.snap', added: 200, removed: 40 },
            { path: 'shared/fixtures/chat/tool-group.json', added: 300, removed: 0 },
            { path: 'bun.lock', added: 500, removed: 100 }
        ])

        expect(breakdown).toEqual({
            total: { added: 1230, removed: 167, files: 6 },
            source: { added: 150, removed: 15, files: 2 },
            tests: { added: 80, removed: 12, files: 1 },
            generated: { added: 1000, removed: 140, files: 3 }
        })
    })

    it('returns zeroed buckets for empty input and clamps invalid line counts', () => {
        expect(computeDiffBreakdown([])).toEqual({
            total: { added: 0, removed: 0, files: 0 },
            source: { added: 0, removed: 0, files: 0 },
            tests: { added: 0, removed: 0, files: 0 },
            generated: { added: 0, removed: 0, files: 0 }
        })

        expect(computeDiffBreakdown([
            { path: 'src/a.ts', added: -5, removed: Number.NaN },
            { path: 'src/b.ts', added: 4.9, removed: 2.1 }
        ])).toEqual({
            total: { added: 4, removed: 2, files: 2 },
            source: { added: 4, removed: 2, files: 2 },
            tests: { added: 0, removed: 0, files: 0 },
            generated: { added: 0, removed: 0, files: 0 }
        })
    })
})

describe('TaskPullRequestSchema diffBreakdown compatibility', () => {
    const basePull = {
        url: 'https://github.com/acme/widget/pull/42',
        number: 42,
        state: 'open' as const,
        title: 'Add diff breakdown',
        headBranch: 'feat/diff',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing' as const,
        checkedAt: 1000
    }

    it('parses legacy rows without diffBreakdown and snapshots with diffBreakdown', () => {
        const legacy = TaskPullRequestSchema.parse(basePull)
        expect(legacy.diffBreakdown).toBeUndefined()

        const breakdown = computeDiffBreakdown([
            { path: 'src/index.ts', added: 30, removed: 5 },
            { path: 'src/index.test.ts', added: 40, removed: 0 }
        ])
        const withBreakdown = TaskPullRequestSchema.parse({
            ...basePull,
            diffBreakdown: breakdown
        })
        expect(withBreakdown.diffBreakdown).toEqual(breakdown)
    })
})
