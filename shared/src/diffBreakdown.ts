import { z } from 'zod'

/**
 * Pure path-only classification and aggregation of diff line counts into
 * authored source, handwritten tests, and generated/regenerated artifacts.
 *
 * Zero file-content scanning; conservative rules so authored work is not
 * misattributed to generated churn. Accepts both POSIX (`/`) and Windows (`\`)
 * separators.
 */

// Exclude build/target/out/bin: repositories commonly keep authored scripts or source there.
const GENERATED_DIRECTORY =
    /(?:^|[/\\])(?:__generated__|__pycache__|__snapshots__|\.next|\.nuxt|coverage|dist|generated|node_modules|vendor)[/\\]|(?:^|[/\\])shared[/\\]fixtures[/\\]/i

// Lockfiles regenerate wholesale rather than reflecting hand-authored diff size.
const LOCKFILE =
    /(?:^|[/\\])(?:bun\.lockb?|cargo\.lock|composer\.lock|deno\.lock|flake\.lock|gemfile\.lock|go\.sum|go\.work\.sum|gradle\.lockfile|mix\.lock|module\.bazel\.lock|npm-shrinkwrap\.json|package-lock\.json|package\.resolved|packages\.lock\.json|pdm\.lock|pipfile\.lock|pixi\.lock|pnpm-lock\.yaml|podfile\.lock|poetry\.lock|pubspec\.lock|uv\.lock|yarn\.lock)$/i

// Generated basenames: .generated/.designer, protobuf, _gen/.gen, _generated, k8s zz_generated, Dart, minified/sourcemaps, snapshots.
const GENERATED_BASENAME =
    /(?:\.(?:generated|designer)\.[^./\\]+|[._](?:pb|pb2|pb2_grpc)\.(?:[^./\\]+\.)*[^./\\]+|[._]gen\.[^./\\]+|_generated\.[^./\\]+|(?:^|[/\\])zz_generated\.(?:conversion|deepcopy|defaults|managed|managedlist|model_name|openapi|prerelease-lifecycle|register|resolvers|validations)\.go|\.(?:g|freezed)\.dart|\.min\.(?:js|css|mjs)|\.(?:js|css|mjs)\.map|\.snap)$/i

// Match test directory segments, not filenames. Keep `specs/` excluded (often design/API specs).
const TEST_DIRECTORY =
    /(?:^|[/\\])(?:__mocks__|__tests__|cypress|e2e|spec|tests?|testdata)[/\\]/i

const TEST_BASENAME = new RegExp(
    `(?:${[
        /\.(?:test|spec)\.[^./\\]+/,
        /[-_](?:test|spec)s?\.[^./\\]+/,
        /(?:^|[/\\])test_[^./\\]*\.py/,
        /(?:^|[/\\])conftest\.py/,
        /(?:^|[/\\])tests\.(?:py|rs)/,
        /\.t\.sol/
    ]
        .map((pattern) => pattern.source)
        .join('|')})$`,
    'i'
)

// Case-sensitive conventional suffixes so files like Contest.java or Latest.kt do not match.
const TEST_TYPE_NAME_SUFFIX = /(?:Test|Tests|Spec)\.(?:java|kt|kts|scala|groovy|cs|swift|php|rb)$/

type DiffCategory = 'source' | 'tests' | 'generated'

export type DiffFileEntry = {
    path: string
    added: number
    removed: number
}

const DiffBucketSchema = z.object({
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    files: z.number().int().nonnegative()
})
type DiffBucket = z.infer<typeof DiffBucketSchema>

export const DiffBreakdownSchema = z.object({
    total: DiffBucketSchema,
    source: DiffBucketSchema,
    tests: DiffBucketSchema,
    generated: DiffBucketSchema
})
export type DiffBreakdown = z.infer<typeof DiffBreakdownSchema>

// unused-export-ok: public shared path predicate API exported via @hapi/protocol/diffBreakdown
export function isGeneratedCodePath(filePath: string): boolean {
    if (!filePath) return false
    return (
        GENERATED_BASENAME.test(filePath)
        || LOCKFILE.test(filePath)
        || GENERATED_DIRECTORY.test(filePath)
    )
}

/**
 * Pure path-only test file detector.
 * Generated paths always win over test paths (e.g. `.snap` snapshots or
 * generated fixtures under test directories are never counted as handwritten tests).
 */
// unused-export-ok: public shared path predicate API exported via @hapi/protocol/diffBreakdown
export function isTestCodePath(filePath: string): boolean {
    if (!filePath || isGeneratedCodePath(filePath)) return false
    return (
        TEST_DIRECTORY.test(filePath)
        || TEST_BASENAME.test(filePath)
        || TEST_TYPE_NAME_SUFFIX.test(filePath)
    )
}

function classifyDiffPath(filePath: string): DiffCategory {
    if (isGeneratedCodePath(filePath)) return 'generated'
    if (isTestCodePath(filePath)) return 'tests'
    return 'source'
}

function normalizeLineCount(value: number): number {
    if (!Number.isFinite(value) || value <= 0) return 0
    return Math.trunc(value)
}

function emptyBucket(): DiffBucket {
    return { added: 0, removed: 0, files: 0 }
}

export function computeDiffBreakdown(entries: readonly DiffFileEntry[]): DiffBreakdown {
    const total = emptyBucket()
    const source = emptyBucket()
    const tests = emptyBucket()
    const generated = emptyBucket()

    for (const entry of entries) {
        const added = normalizeLineCount(entry.added)
        const removed = normalizeLineCount(entry.removed)

        total.added += added
        total.removed += removed
        total.files += 1

        const category = classifyDiffPath(entry.path)
        const bucket = category === 'generated'
            ? generated
            : category === 'tests'
                ? tests
                : source

        bucket.added += added
        bucket.removed += removed
        bucket.files += 1
    }

    return { total, source, tests, generated }
}
