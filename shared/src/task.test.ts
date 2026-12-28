import { describe, expect, it } from 'bun:test'
import {
    LEGACY_TASK_ERROR_PREFIX,
    TASK_COLUMNS,
    TASK_ERROR_CODES,
    TASK_ERROR_PREFIX,
    TASK_TITLE_MAX_LENGTH,
    decodeTaskError,
    deriveTaskTitle,
    encodeTaskError,
    formatTaskErrorText,
    TaskSchema,
    TaskPullRequestSchema,
    TaskRunSchema,
    TaskSpawnConfigSchema,
    isTaskColumn,
    isTaskRunning,
    taskNeedsAttention
} from './task'

function makeTask(overrides: Record<string, unknown> = {}) {
    return {
        id: 'task-1',
        namespace: 'default',
        title: 'Fix the flaky test',
        prompt: 'Investigate hub/src/store flakiness and fix it.',
        column: 'ready',
        machineId: 'machine-1',
        workdir: '/repo',
        isolation: 'worktree',
        worktreeName: null,
        baseRef: 'main',
        branch: null,
        worktreePath: null,
        spawn: { flavor: 'claude', permissionMode: 'default' },
        currentSessionId: null,
        lastRunId: null,
        lastRunStatus: null,
        lastError: null,
        pullRequest: null,
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
        seq: 0,
        ...overrides
    }
}

describe('TaskSchema', () => {
    it('accepts a fully specified task', () => {
        const parsed = TaskSchema.parse(makeTask())
        expect(parsed.column).toBe('ready')
        expect(parsed.spawn.flavor).toBe('claude')
    })

    it('rejects an unknown column', () => {
        expect(TaskSchema.safeParse(makeTask({ column: 'archived' })).success).toBe(false)
    })

    it('rejects an unknown agent flavor', () => {
        expect(TaskSchema.safeParse(makeTask({ spawn: { flavor: 'nope' } })).success).toBe(false)
    })

    it('requires nullable fields to be present, not omitted', () => {
        const { branch, ...withoutBranch } = makeTask()
        expect(branch).toBeNull()
        expect(TaskSchema.safeParse(withoutBranch).success).toBe(false)
    })
})

describe('TaskPullRequestSchema', () => {
    const snapshot = {
        url: 'https://github.com/acme/widget/pull/7',
        number: 7,
        state: 'open',
        title: 'Fix the parser',
        headBranch: 'hapi/fix',
        baseBranch: 'main',
        isDraft: false,
        mergeable: null,
        checks: 'pending',
        checkedAt: 1
    }

    it('accepts a snapshot with an undecided mergeable verdict', () => {
        expect(TaskPullRequestSchema.parse(snapshot).mergeable).toBeNull()
    })

    it('rejects an unknown state or check verdict', () => {
        expect(TaskPullRequestSchema.safeParse({ ...snapshot, state: 'draft' }).success).toBe(false)
        expect(TaskPullRequestSchema.safeParse({ ...snapshot, checks: 'green' }).success).toBe(false)
    })

    it('rides on a task as a nullable field', () => {
        expect(TaskSchema.parse(makeTask({ pullRequest: snapshot })).pullRequest?.number).toBe(7)
        const { pullRequest, ...withoutPr } = makeTask()
        expect(pullRequest).toBeNull()
        expect(TaskSchema.safeParse(withoutPr).success).toBe(false)
    })
})

describe('TaskSpawnConfigSchema', () => {
    it('needs nothing but a flavor', () => {
        expect(TaskSpawnConfigSchema.parse({ flavor: 'codex' })).toEqual({ flavor: 'codex' })
    })
})

describe('TaskRunSchema', () => {
    it('keeps the reproducibility anchor separate from the requested ref', () => {
        const run = TaskRunSchema.parse({
            id: 'run-1',
            taskId: 'task-1',
            sessionId: 'sess-1',
            status: 'succeeded',
            origin: 'user',
            baseRef: 'main',
            baseCommit: 'c0ffee',
            branch: 'hapi/0821-fix',
            worktreePath: '/repo-worktrees/0821-fix',
            startedAt: 1,
            endedAt: 2,
            error: null
        })
        expect(run.baseRef).toBe('main')
        expect(run.baseCommit).toBe('c0ffee')
    })
})

describe('helpers', () => {
    it('isTaskColumn guards every declared column and nothing else', () => {
        for (const column of TASK_COLUMNS) {
            expect(isTaskColumn(column)).toBe(true)
        }
        expect(isTaskColumn('archived')).toBe(false)
        expect(isTaskColumn(null)).toBe(false)
    })

    it('taskNeedsAttention covers blocked and review, but not archived cards', () => {
        expect(taskNeedsAttention({ column: 'blocked', archivedAt: null })).toBe(true)
        expect(taskNeedsAttention({ column: 'review', archivedAt: null })).toBe(true)
        expect(taskNeedsAttention({ column: 'running', archivedAt: null })).toBe(false)
        expect(taskNeedsAttention({ column: 'review', archivedAt: 123 })).toBe(false)
    })

    it('isTaskRunning needs both the column and the run status', () => {
        expect(isTaskRunning({ column: 'running', lastRunStatus: 'running' })).toBe(true)
        expect(isTaskRunning({ column: 'running', lastRunStatus: 'orphaned' })).toBe(false)
        expect(isTaskRunning({ column: 'review', lastRunStatus: 'running' })).toBe(false)
    })
})

describe('deriveTaskTitle', () => {
    it('takes the first non-empty line and collapses whitespace', () => {
        expect(deriveTaskTitle('\n\n  Fix   the   parser \nand add tests')).toBe('Fix the parser')
    })

    it('returns an empty string for a blank prompt', () => {
        expect(deriveTaskTitle('   \n\n')).toBe('')
    })

    it('truncates on a word boundary', () => {
        const prompt = 'Rewrite the tokenizer so that it stops choking on nested template literals in TypeScript files'
        const title = deriveTaskTitle(prompt)

        expect(title.endsWith('...')).toBe(true)
        expect(title.length).toBeLessThanOrEqual(TASK_TITLE_MAX_LENGTH + 3)
        expect(prompt.startsWith(title.slice(0, -3))).toBe(true)
        // The break landed between words, not mid-word.
        expect(title.slice(0, -3).endsWith(' ')).toBe(false)
        expect(prompt[title.length - 3]).toBe(' ')
    })

    it('hard-clips a single unbroken token rather than collapsing to nothing', () => {
        const title = deriveTaskTitle('x'.repeat(200))
        expect(title).toBe(`${'x'.repeat(TASK_TITLE_MAX_LENGTH)}...`)
    })
})

describe('task error encoding, decoding, and formatting', () => {
    it('encodes with dugong: prefix and decodes both dugong: and legacy hapi: prefixes', () => {
        expect(TASK_ERROR_PREFIX).toBe('dugong:')
        expect(LEGACY_TASK_ERROR_PREFIX).toBe('hapi:')

        for (const code of TASK_ERROR_CODES) {
            const encoded = encodeTaskError(code)
            expect(encoded).toBe(`dugong:${code}`)
            expect(decodeTaskError(encoded)).toEqual({ code })
            expect(decodeTaskError(`${LEGACY_TASK_ERROR_PREFIX}${code}`)).toEqual({ code })

            const withDetail = encodeTaskError(code, 'socket hung up')
            expect(withDetail).toBe(`dugong:${code}|socket hung up`)
            expect(decodeTaskError(withDetail)).toEqual({ code, detail: 'socket hung up' })
            expect(decodeTaskError(`${LEGACY_TASK_ERROR_PREFIX}${code}|socket hung up`)).toEqual({
                code,
                detail: 'socket hung up'
            })
        }
    })

    it('returns null from decodeTaskError for unknown codes or non-coded errors', () => {
        expect(decodeTaskError(null)).toBeNull()
        expect(decodeTaskError(undefined)).toBeNull()
        expect(decodeTaskError('')).toBeNull()
        expect(decodeTaskError('runner offline')).toBeNull()
        expect(decodeTaskError('dugong:unknown.code')).toBeNull()
        expect(decodeTaskError('hapi:unknown.code')).toBeNull()
    })

    it('formats all built-in codes in zh-CN (default) and en without exposing raw prefixes', () => {
        for (const code of TASK_ERROR_CODES) {
            const zhFromNew = formatTaskErrorText(encodeTaskError(code))
            const zhFromLegacy = formatTaskErrorText(`${LEGACY_TASK_ERROR_PREFIX}${code}`)
            expect(zhFromNew).toBeTruthy()
            expect(zhFromNew).toBe(zhFromLegacy)
            expect(zhFromNew).not.toContain('dugong:')
            expect(zhFromNew).not.toContain('hapi:')

            const zhDetail = formatTaskErrorText(encodeTaskError(code, 'connection reset'), 'zh-CN')
            expect(zhDetail).toBe(`${zhFromNew}（connection reset）`)

            const enFromNew = formatTaskErrorText(encodeTaskError(code), 'en')
            const enFromLegacy = formatTaskErrorText(`${LEGACY_TASK_ERROR_PREFIX}${code}`, 'en')
            expect(enFromNew).toBeTruthy()
            expect(enFromNew).toBe(enFromLegacy)
            expect(enFromNew).not.toContain('dugong:')
            expect(enFromNew).not.toContain('hapi:')

            const enDetail = formatTaskErrorText(`${LEGACY_TASK_ERROR_PREFIX}${code}|connection reset`, 'en')
            expect(enDetail).toBe(`${enFromNew} (connection reset)`)
        }
    })

    it('preserves raw git/agent error output verbatim and returns null for blank inputs', () => {
        expect(formatTaskErrorText('protected branch hook declined')).toBe('protected branch hook declined')
        expect(formatTaskErrorText('runner offline', 'en')).toBe('runner offline')
        expect(formatTaskErrorText(null)).toBeNull()
        expect(formatTaskErrorText(undefined)).toBeNull()
        expect(formatTaskErrorText('')).toBeNull()
        expect(formatTaskErrorText('   ')).toBeNull()
    })
})
