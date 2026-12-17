import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { assistantRepoKey } from '@hapi/protocol'
import { Store } from '../../hub/src/store'
import { isPathInside } from './isolation'

export const BUILTIN_SEED_PRESETS = [
    'empty',
    'basic',
    'pilot-lanes',
    'codex-session',
    'bug-reports'
] as const

export type BuiltinSeedPreset = typeof BUILTIN_SEED_PRESETS[number]

const CustomWorkspaceUserSchema = z.object({
    name: z.string().min(1),
    paths: z.array(z.string().min(1))
})

const CustomSessionSchema = z.object({
    key: z.string().optional(),
    tag: z.string().min(1),
    name: z.string().min(1),
    path: z.string().min(1),
    flavor: z.string().default('codex'),
    model: z.string().optional(),
    active: z.boolean().default(true),
    messages: z.array(z.object({
        localId: z.string().optional(),
        content: z.unknown()
    })).default([])
})

const CustomTaskSchema = z.object({
    title: z.string().min(1),
    prompt: z.string().min(1),
    workdir: z.string().min(1),
    column: z.enum(['backlog', 'ready', 'running', 'blocked', 'review', 'done']).default('review'),
    flavor: z.string().default('codex'),
    sessionKey: z.string().optional(),
    pullRequest: z.record(z.string(), z.unknown()).optional(),
    autoReview: z.object({
        headSha: z.string().min(1),
        prNumber: z.number().int().positive(),
        model: z.string().min(1),
        outcome: z.enum(['ok', 'failed']).default('ok'),
        summary: z.string().nullable().default(null),
        findings: z.array(z.object({
            severity: z.enum(['major', 'minor']),
            file: z.string(),
            line: z.number().int().positive().nullable(),
            title: z.string(),
            detail: z.string()
        })).default([]),
        error: z.string().nullable().default(null)
    }).optional()
})

const CustomBugReportSchema = z.object({
    reporterName: z.string().nullable().default('verify-user'),
    text: z.string().min(1),
    status: z.string().optional()
})

const CustomSeedFileSchema = z.object({
    namespace: z.string().default('default'),
    workspaceUsers: z.array(CustomWorkspaceUserSchema).default([]),
    sessions: z.array(CustomSessionSchema).default([]),
    tasks: z.array(CustomTaskSchema).default([]),
    bugReports: z.array(CustomBugReportSchema).default([])
})

export type SeedResult = {
    preset: string
    dbPath: string
    reset: boolean
    namespace: string
    workspaceUsers: Array<{ id: string; name: string; paths: string[] }>
    sessions: Array<{ id: string; name: string; tag: string; urlPath: string }>
    tasks: Array<{ id: string; title: string; column: string; sessionId: string | null }>
    bugReports: Array<{ id: string; status: string; text: string }>
    routes: string[]
}

function resetSqliteFiles(dbPath: string): void {
    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
}

function attachSessionToTask(
    dbPath: string,
    taskId: string,
    sessionId: string,
    column: string,
    activeSession: boolean
): void {
    const db = new Database(dbPath)
    const now = Date.now()
    try {
        db.prepare(`
            UPDATE tasks
            SET current_session_id = ?, column_id = ?, last_run_status = ?, updated_at = ?
            WHERE id = ?
        `).run(sessionId, column, column === 'running' ? 'running' : 'succeeded', now, taskId)
        db.prepare(`
            UPDATE sessions
            SET task_id = ?, active = ?, active_at = ?, updated_at = ?
            WHERE id = ?
        `).run(taskId, activeSession ? 1 : 0, now, now, sessionId)
        db.prepare('UPDATE messages SET invoked_at = created_at WHERE session_id = ? AND invoked_at IS NULL')
            .run(sessionId)
    } finally {
        db.close()
    }
}

function markSessionActive(dbPath: string, sessionId: string, active: boolean): void {
    const db = new Database(dbPath)
    const now = Date.now()
    try {
        db.prepare('UPDATE sessions SET active = ?, active_at = ?, updated_at = ? WHERE id = ?')
            .run(active ? 1 : 0, now, now, sessionId)
        db.prepare('UPDATE messages SET invoked_at = created_at WHERE session_id = ? AND invoked_at IS NULL')
            .run(sessionId)
    } finally {
        db.close()
    }
}

function codexMessageEnvelope(text: string, id: string) {
    return {
        role: 'agent',
        content: {
            type: 'codex',
            data: { type: 'message', message: text, id }
        },
        meta: { sentFrom: 'verify-seed' }
    }
}

function userMessageEnvelope(text: string, extraMeta?: Record<string, unknown>) {
    return {
        role: 'user',
        content: { type: 'text', text },
        meta: { sentFrom: 'webapp', ...extraMeta }
    }
}

function seedBasic(store: Store, dbPath: string, namespace: string, result: SeedResult): void {
    const workRoot = '/tmp/dugong-verify-work/basic'
    const user = store.workspaceUsers.create({
        namespace,
        name: 'verify-user',
        paths: [workRoot]
    })
    result.workspaceUsers.push({ id: user.id, name: user.name, paths: [...user.paths] })

    const session = store.sessions.getOrCreateSession(
        'verify-basic-session',
        {
            path: workRoot,
            host: 'verify-host',
            version: 'verify',
            flavor: 'codex',
            name: 'Verify Basic Session'
        },
        { controlledByUser: false, requests: {}, completedRequests: {} },
        namespace,
        'gpt-5.4'
    )
    store.messages.addMessage(
        session.id,
        userMessageEnvelope('Verify basic conversation rendering in isolated web view.'),
        'verify-basic-u1'
    )
    store.messages.addMessage(
        session.id,
        codexMessageEnvelope('Basic verification reply rendered from isolated SQLite fixture.', 'verify-basic-a1'),
        'verify-basic-a1'
    )

    const task = store.tasks.create({
        namespace,
        title: 'Verify Basic Task',
        prompt: 'Verify basic conversation rendering in isolated web view.',
        workdir: workRoot,
        column: 'review',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    attachSessionToTask(dbPath, task.id, session.id, 'review', true)

    result.sessions.push({
        id: session.id,
        name: 'Verify Basic Session',
        tag: 'verify-basic-session',
        urlPath: `/sessions/${session.id}`
    })
    result.tasks.push({ id: task.id, title: task.title, column: 'review', sessionId: session.id })
    result.routes.push('/sessions', `/sessions/${session.id}`, '/settings')
}

function seedPilotLanes(store: Store, dbPath: string, namespace: string, result: SeedResult): void {
    const pilotRoot = '/tmp/dugong-verify-work/pilot'
    const regularRoot = '/tmp/dugong-verify-work/regular'
    const now = Date.now()

    const pilotUser = store.workspaceUsers.create({
        namespace,
        name: 'verify-pilot',
        paths: [pilotRoot]
    })
    const regularUser = store.workspaceUsers.create({
        namespace,
        name: 'verify-user',
        paths: [regularRoot]
    })
    result.workspaceUsers.push(
        { id: pilotUser.id, name: pilotUser.name, paths: [...pilotUser.paths] },
        { id: regularUser.id, name: regularUser.name, paths: [...regularUser.paths] }
    )

    // 1. Needs-you: red CI PR + automation feedback message in session
    const redSession = store.sessions.getOrCreateSession(
        'verify-pilot-ci-red',
        { path: `${pilotRoot}/ci-red`, host: 'verify-host', version: 'verify', flavor: 'codex', name: 'Pilot: CI Failure Card' },
        { controlledByUser: false, requests: {}, completedRequests: {} },
        namespace,
        'gpt-5.4'
    )
    store.messages.addMessage(
        redSession.id,
        userMessageEnvelope('Fix flaky status check and push PR.'),
        'pilot-red-u1'
    )
    store.messages.addMessage(
        redSession.id,
        codexMessageEnvelope('Opened pull request #101 with initial changes.', 'pilot-red-a1'),
        'pilot-red-a1'
    )
    store.messages.addMessage(
        redSession.id,
        userMessageEnvelope(
            'PR #101 CI failed on test (ubuntu). Fix the root cause and push.',
            { sentFrom: 'automation', automation: 'ci' }
        ),
        'pilot-red-auto1'
    )
    const redTask = store.tasks.create({
        namespace,
        title: 'Pilot: CI Failure Card',
        prompt: 'Fix flaky status check and push PR.',
        workdir: `${pilotRoot}/ci-red`,
        column: 'review',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    store.tasks.setPullRequest(redTask.id, namespace, {
        url: 'https://github.com/example/dugong/pull/101',
        number: 101,
        state: 'open',
        title: 'fix: status check',
        headBranch: 'fix/status-check',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'failing',
        checkedAt: now,
        headSha: 'aaa1111222233334444555566667777888899990',
        mergeState: 'unstable',
        reviewDecision: 'none',
        failingChecks: [{ name: 'test (ubuntu)', url: 'https://github.com/example/dugong/actions/runs/101' }],
        openedAt: now - 300_000
    })
    attachSessionToTask(dbPath, redTask.id, redSession.id, 'review', false)

    // 2. In-review: open PR with automatic review findings
    const reviewSession = store.sessions.getOrCreateSession(
        'verify-pilot-in-review',
        { path: `${pilotRoot}/in-review`, host: 'verify-host', version: 'verify', flavor: 'codex', name: 'Pilot: Auto Reviewed Card' },
        { controlledByUser: false, requests: {}, completedRequests: {} },
        namespace,
        'gpt-5.4'
    )
    store.messages.addMessage(
        reviewSession.id,
        userMessageEnvelope('Add verification manifest builder.'),
        'pilot-rev-u1'
    )
    store.messages.addMessage(
        reviewSession.id,
        codexMessageEnvelope('Implemented evidence manifest builder and opened PR #102.', 'pilot-rev-a1'),
        'pilot-rev-a1'
    )
    store.messages.addMessage(
        reviewSession.id,
        userMessageEnvelope('Also guard malformed trailing lines in the JSONL aggregator.'),
        'pilot-rev-u2'
    )
    const reviewTask = store.tasks.create({
        namespace,
        title: 'Pilot: Auto Reviewed Card',
        prompt: 'Add verification manifest builder.',
        workdir: `${pilotRoot}/in-review`,
        column: 'review',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    const reviewSha = 'bbb1111222233334444555566667777888899990'
    store.tasks.setPullRequest(reviewTask.id, namespace, {
        url: 'https://github.com/example/dugong/pull/102',
        number: 102,
        state: 'open',
        title: 'feat: evidence manifest builder',
        headBranch: 'feat/evidence-manifest',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing',
        checkedAt: now,
        headSha: reviewSha,
        mergeState: 'blocked',
        reviewDecision: 'none',
        openedAt: now - 180_000
    })
    store.taskAutoReviews.record({
        taskId: reviewTask.id,
        headSha: reviewSha,
        prNumber: 102,
        model: 'review-model',
        outcome: 'ok',
        summary: 'No major issues; one minor edge-case suggestion.',
        findings: [
            {
                severity: 'minor',
                file: 'scripts/verify/evidence.ts',
                line: 42,
                title: 'Guard malformed JSONL lines',
                detail: 'Skip truncated trailing lines gracefully when aggregating logs.'
            }
        ],
        error: null,
        createdAt: now - 60_000
    })
    const handoffV1 = store.taskHandoffs.create({
        taskId: reviewTask.id,
        headSha: 'bbb0000111122223333444455556666777788880',
        changes: [
            'Added isolated dugong-verify up/down lifecycle',
            'Captured assertions and logs into evidence.json'
        ],
        checks: [
            { text: 'Starts isolated hub and web under 1 minute', status: 'pass' }
        ],
        evidence: [
            { kind: 'test', label: 'verify.e2e.test.ts (13/13)', passed: true }
        ],
        createdAt: now - 120_000
    })
    store.taskHandoffs.decide(handoffV1.id, 'rejected', 'Attach desktop screenshot evidence.', now - 90_000)
    const handoffV2Id = randomUUID()
    const shotAssetId = randomUUID()
    const shotDir = join(dirname(dbPath), 'handoff-evidence', handoffV2Id)
    mkdirSync(shotDir, { recursive: true, mode: 0o700 })
    // Valid 1x1 PNG so thumbnail and lightbox load with HTTP 200 during verify runs.
    const tinyPng = Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c6368686800000037000c51065e670000000049454e44ae426082',
        'hex'
    )
    writeFileSync(join(shotDir, shotAssetId), tinyPng, { mode: 0o600 })
    store.taskHandoffs.create({
        id: handoffV2Id,
        taskId: reviewTask.id,
        headSha: reviewSha,
        changes: [
            'Added isolated dugong-verify up/down lifecycle',
            'Captured assertions and logs into evidence.json',
            'Added stale-build detection in doctor'
        ],
        checks: [
            { text: 'Starts isolated hub and web under 1 minute', status: 'pass' },
            { text: 'Leaves zero stray processes after down', status: 'pass' },
            { text: 'Keep 7-day screenshot retention?', status: 'question', detail: 'Awaiting owner decision' }
        ],
        evidence: [
            {
                kind: 'screenshot',
                label: 'verify-desktop.png',
                summary: '/sessions/review',
                assetId: shotAssetId,
                mimeType: 'image/png',
                url: null,
                passed: true
            },
            {
                kind: 'test',
                label: 'verify.e2e.test.ts (13/13)',
                summary: 'All 13 assertions passed',
                assetId: null,
                mimeType: null,
                url: null,
                passed: true
            }
        ],
        createdAt: now - 30_000
    })
    attachSessionToTask(dbPath, reviewTask.id, reviewSession.id, 'review', false)

    // 3. Working: actively fixing CI
    const workingTask = store.tasks.create({
        namespace,
        title: 'Pilot: Working On CI Fix',
        prompt: 'Resolve failing integration test on PR #103.',
        workdir: `${pilotRoot}/working`,
        column: 'running',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    store.tasks.setPullRequest(workingTask.id, namespace, {
        url: 'https://github.com/example/dugong/pull/103',
        number: 103,
        state: 'open',
        title: 'fix: integration cleanup',
        headBranch: 'fix/integration-cleanup',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'failing',
        checkedAt: now,
        headSha: 'ccc1111222233334444555566667777888899990',
        mergeState: 'unstable',
        reviewDecision: 'none',
        failingChecks: [{ name: 'integration', url: null }],
        openedAt: now - 120_000
    })

    // 3b. Working: reporting live semantic progress + repo memory in context
    const progressWorkdir = `${pilotRoot}/progress`
    const progressTask = store.tasks.create({
        namespace,
        title: 'Pilot: Writing Unit Tests',
        prompt: 'Add unit tests for progress self-reporting and memory delivery.',
        workdir: progressWorkdir,
        column: 'running',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    store.tasks.setProgress(progressTask.id, namespace, {
        text: 'Writing unit tests',
        percent: 60,
        updatedAt: now - 15_000
    })
    store.assistant.createMemory({
        namespace,
        workspaceUserId: pilotUser.id,
        scope: 'repo',
        scopeRef: assistantRepoKey(progressWorkdir),
        name: 'design-tokens-only',
        description: 'Use --app-* tokens from web/DESIGN.md; never hardcode rgba()',
        type: 'feedback',
        body: 'All web UI colors must come from CSS tokens defined in web/DESIGN.md.',
        author: 'human'
    })

    // 4. Mergeable: green CI and clean merge state
    const mergeableTask = store.tasks.create({
        namespace,
        title: 'Pilot: Ready To Merge Card',
        prompt: 'Tidy sidebar lane labels.',
        workdir: `${pilotRoot}/mergeable`,
        column: 'review',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    store.tasks.setPullRequest(mergeableTask.id, namespace, {
        url: 'https://github.com/example/dugong/pull/104',
        number: 104,
        state: 'open',
        title: 'chore: tidy sidebar lane labels',
        headBranch: 'chore/lane-labels',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing',
        checkedAt: now,
        headSha: 'ddd1111222233334444555566667777888899990',
        mergeState: 'clean',
        reviewDecision: 'approved',
        openedAt: now - 600_000
    })

    // 5. Done
    const doneTask = store.tasks.create({
        namespace,
        title: 'Pilot: Merged Card',
        prompt: 'Ship initial pilot toggle.',
        workdir: `${pilotRoot}/done`,
        column: 'done',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })
    store.tasks.setPullRequest(doneTask.id, namespace, {
        url: 'https://github.com/example/dugong/pull/100',
        number: 100,
        state: 'merged',
        title: 'feat: initial pilot toggle',
        headBranch: 'feat/pilot-toggle',
        baseBranch: 'main',
        isDraft: false,
        mergeable: true,
        checks: 'passing',
        checkedAt: now - 3_600_000,
        headSha: 'eee1111222233334444555566667777888899990',
        mergeState: 'clean',
        reviewDecision: 'approved',
        openedAt: now - 7_200_000
    })
    const doneHandoff = store.taskHandoffs.create({
        taskId: doneTask.id,
        headSha: 'eee1111222233334444555566667777888899990',
        changes: ['Added DUGONG_PILOT_USERS scope guard'],
        checks: [{ text: 'Pilot tests pass', status: 'pass' }],
        evidence: [{ kind: 'test', label: 'pilot.test.ts (4/4)', passed: true }],
        createdAt: now - 4_000_000
    })
    store.taskHandoffs.decide(doneHandoff.id, 'merged', null, now - 3_600_000)

    // 6. Regular (non-pilot) user task to verify column mode stays unchanged
    const regularTask = store.tasks.create({
        namespace,
        title: 'Regular User Card',
        prompt: 'Keep classic column grouping for non-pilot users.',
        workdir: `${regularRoot}/classic`,
        column: 'review',
        isolation: 'worktree',
        spawn: { flavor: 'codex', model: 'gpt-5.4' }
    })

    result.sessions.push(
        { id: redSession.id, name: 'Pilot: CI Failure Card', tag: 'verify-pilot-ci-red', urlPath: `/sessions/${redSession.id}` },
        { id: reviewSession.id, name: 'Pilot: Auto Reviewed Card', tag: 'verify-pilot-in-review', urlPath: `/sessions/${reviewSession.id}` }
    )
    result.tasks.push(
        { id: redTask.id, title: redTask.title, column: 'review', sessionId: redSession.id },
        { id: reviewTask.id, title: reviewTask.title, column: 'review', sessionId: reviewSession.id },
        { id: workingTask.id, title: workingTask.title, column: 'running', sessionId: null },
        { id: progressTask.id, title: progressTask.title, column: 'running', sessionId: null },
        { id: mergeableTask.id, title: mergeableTask.title, column: 'review', sessionId: null },
        { id: doneTask.id, title: doneTask.title, column: 'done', sessionId: null },
        { id: regularTask.id, title: regularTask.title, column: 'review', sessionId: null }
    )
    result.routes.push('/sessions', `/sessions/${redSession.id}`, `/sessions/${reviewSession.id}`)
}

function seedCodexSession(store: Store, dbPath: string, namespace: string, result: SeedResult): void {
    const workRoot = '/tmp/dugong-verify-work/codex'
    const session = store.sessions.getOrCreateSession(
        'verify-codex-session',
        {
            path: workRoot,
            host: 'verify-host',
            version: 'verify',
            flavor: 'codex',
            codexSessionId: 'verify-codex-native',
            name: 'Verify Codex Session'
        },
        { controlledByUser: false, requests: {}, completedRequests: {} },
        namespace,
        'gpt-5.4',
        undefined,
        'xhigh'
    )

    const messages = [
        {
            localId: 'verify-codex-u1',
            content: userMessageEnvelope('Show reasoning, MCP call, and plan status in web UI.')
        },
        {
            localId: 'verify-codex-a1',
            content: codexMessageEnvelope('Codex verification response visible in web UI.', 'verify-codex-msg-1')
        },
        {
            localId: 'verify-codex-r1',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'reasoning',
                        message: 'Verify reasoning block renders cleanly.',
                        id: 'verify-codex-reason-1'
                    }
                },
                meta: { sentFrom: 'verify-seed' }
            }
        },
        {
            localId: 'verify-codex-t1',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call',
                        name: 'mcp__verify__lookup_context',
                        callId: 'verify-mcp-call-1',
                        input: { server: 'verify-mcp', tool: 'lookup_context', query: 'plan card' },
                        id: 'verify-tool-1'
                    }
                },
                meta: { sentFrom: 'verify-seed' }
            }
        },
        {
            localId: 'verify-codex-tr1',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: 'verify-mcp-call-1',
                        output: { server: 'verify-mcp', tool: 'lookup_context', result: 'Context found.' },
                        id: 'verify-tool-result-1'
                    }
                },
                meta: { sentFrom: 'verify-seed' }
            }
        },
        {
            localId: 'verify-codex-p1',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'plan_update',
                        plan: [
                            { step: 'Inspect event stream', status: 'completed' },
                            { step: 'Render plan card', status: 'in_progress' },
                            { step: 'Verify web DOM', status: 'pending' }
                        ],
                        id: 'verify-plan-1'
                    }
                },
                meta: { sentFrom: 'verify-seed' }
            }
        }
    ]

    for (const msg of messages) {
        store.messages.addMessage(session.id, msg.content, msg.localId)
    }
    markSessionActive(dbPath, session.id, true)

    result.sessions.push({
        id: session.id,
        name: 'Verify Codex Session',
        tag: 'verify-codex-session',
        urlPath: `/sessions/${session.id}`
    })
    result.routes.push(`/sessions/${session.id}`)
}

function seedBugReports(store: Store, namespace: string, result: SeedResult): void {
    const user = store.workspaceUsers.create({
        namespace,
        name: 'verify-reporter',
        paths: ['/tmp/dugong-verify-work/reports']
    })
    result.workspaceUsers.push({ id: user.id, name: user.name, paths: [...user.paths] })

    const first = store.bugReports.create({
        namespace,
        sourceHub: 'verify-hub',
        reporterId: user.id,
        reporterName: user.name,
        text: 'Sidebar filter resets after switching between sessions.',
        sessionId: null,
        taskId: null,
        screenshots: [],
        context: { route: '/sessions', hubLabel: 'verify-hub' }
    })
    const second = store.bugReports.create({
        namespace,
        sourceHub: 'verify-hub',
        reporterId: user.id,
        reporterName: user.name,
        text: 'Settings page keeps stale badge after reload.',
        sessionId: null,
        taskId: null,
        screenshots: [],
        context: { route: '/settings', hubLabel: 'verify-hub' }
    })

    result.bugReports.push(
        { id: first.id, status: first.status, text: first.text },
        { id: second.id, status: second.status, text: second.text }
    )
    result.routes.push('/settings/bug-reports')
}

function seedFromFile(store: Store, dbPath: string, filePath: string, result: SeedResult): void {
    const spec = CustomSeedFileSchema.parse(JSON.parse(readFileSync(resolve(filePath), 'utf8')))
    const namespace = spec.namespace
    result.namespace = namespace

    for (const u of spec.workspaceUsers) {
        const created = store.workspaceUsers.create({ namespace, name: u.name, paths: u.paths })
        result.workspaceUsers.push({ id: created.id, name: created.name, paths: [...created.paths] })
    }

    const sessionByKey = new Map<string, string>()
    for (const s of spec.sessions) {
        const created = store.sessions.getOrCreateSession(
            s.tag,
            { path: s.path, host: 'verify-host', version: 'verify', flavor: s.flavor, name: s.name },
            { controlledByUser: false, requests: {}, completedRequests: {} },
            namespace,
            s.model
        )
        for (const msg of s.messages) {
            store.messages.addMessage(created.id, msg.content, msg.localId ?? randomUUID())
        }
        markSessionActive(dbPath, created.id, s.active)
        if (s.key) sessionByKey.set(s.key, created.id)
        result.sessions.push({
            id: created.id,
            name: s.name,
            tag: s.tag,
            urlPath: `/sessions/${created.id}`
        })
        result.routes.push(`/sessions/${created.id}`)
    }

    for (const t of spec.tasks) {
        const created = store.tasks.create({
            namespace,
            title: t.title,
            prompt: t.prompt,
            workdir: t.workdir,
            column: t.column,
            isolation: 'worktree',
            spawn: { flavor: t.flavor }
        })
        if (t.pullRequest) {
            store.tasks.setPullRequest(created.id, namespace, t.pullRequest)
        }
        if (t.autoReview) {
            store.taskAutoReviews.record({
                taskId: created.id,
                headSha: t.autoReview.headSha,
                prNumber: t.autoReview.prNumber,
                model: t.autoReview.model,
                outcome: t.autoReview.outcome,
                summary: t.autoReview.summary,
                findings: t.autoReview.findings,
                error: t.autoReview.error,
                createdAt: Date.now()
            })
        }
        const linkedSessionId = t.sessionKey ? sessionByKey.get(t.sessionKey) ?? null : null
        if (linkedSessionId) {
            attachSessionToTask(dbPath, created.id, linkedSessionId, t.column, true)
        }
        result.tasks.push({ id: created.id, title: created.title, column: t.column, sessionId: linkedSessionId })
    }

    for (const report of spec.bugReports) {
        const created = store.bugReports.create({
            namespace,
            sourceHub: 'verify-hub',
            reporterId: null,
            reporterName: report.reporterName,
            text: report.text,
            sessionId: null,
            taskId: null,
            screenshots: [],
            context: { source: 'verify-seed' }
        })
        result.bugReports.push({ id: created.id, status: created.status, text: created.text })
    }
    if (spec.bugReports.length > 0) {
        result.routes.push('/settings/bug-reports')
    }
}

export function validateSeedOptions(options: {
    preset?: string
    filePath?: string
}): void {
    if (options.filePath) {
        const resolved = resolve(options.filePath)
        CustomSeedFileSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')))
        return
    }
    const preset = options.preset ?? 'basic'
    if (!(BUILTIN_SEED_PRESETS as readonly string[]).includes(preset)) {
        throw new Error(
            `Unknown seed preset ${JSON.stringify(preset)}. Available presets: ${BUILTIN_SEED_PRESETS.join(', ')}`
        )
    }
}

export function runSeedDatabase(options: {
    dbPath: string
    allowedStateDir: string
    preset?: string
    filePath?: string
    reset?: boolean
    namespace?: string
}): SeedResult {
    validateSeedOptions({ preset: options.preset, filePath: options.filePath })
    const dbPath = resolve(options.dbPath)
    if (!isPathInside(dbPath, options.allowedStateDir)) {
        throw new Error(`Refusing to seed DB outside isolated stateDir: ${dbPath}`)
    }

    const preset = options.filePath ? `file:${resolve(options.filePath)}` : (options.preset ?? 'basic')
    const reset = options.reset === true
    const namespace = options.namespace ?? 'default'

    mkdirSync(dirname(dbPath), { recursive: true })
    if (reset) {
        resetSqliteFiles(dbPath)
    }

    const result: SeedResult = {
        preset,
        dbPath,
        reset,
        namespace,
        workspaceUsers: [],
        sessions: [],
        tasks: [],
        bugReports: [],
        routes: []
    }

    const store = new Store(dbPath)
    try {
        if (options.filePath) {
            seedFromFile(store, dbPath, options.filePath, result)
        } else {
            switch (preset) {
                case 'empty':
                    result.routes.push('/sessions')
                    break
                case 'basic':
                    seedBasic(store, dbPath, namespace, result)
                    break
                case 'pilot-lanes':
                    seedPilotLanes(store, dbPath, namespace, result)
                    break
                case 'codex-session':
                    seedCodexSession(store, dbPath, namespace, result)
                    break
                case 'bug-reports':
                    seedBugReports(store, namespace, result)
                    break
                default:
                    throw new Error(
                        `Unknown seed preset ${JSON.stringify(preset)}. Available presets: ${BUILTIN_SEED_PRESETS.join(', ')}`
                    )
            }
        }
    } finally {
        store.close()
    }

    result.routes = Array.from(new Set(result.routes))
    return result
}
