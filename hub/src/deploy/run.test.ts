import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it, spyOn } from 'bun:test'
import { SCHEMA_VERSION, Store } from '../store'
import { logUnhandledRejection } from '../startHub'
import { RpcTargetMissingError } from '../sync/rpcGateway'
import { DeployConfigSchema } from './config'
import {
    evaluateRollbackSchemaSafetyForTests,
    extractDryRunErrorLines,
    isCommitAncestorOfLive,
    runDeployProcess,
    sanitizeDryRunDatabase,
    waitForHubForTests
} from './run'

describe('dry-run error line detection', () => {
    it('ignores expected offline-runner RpcTargetMissingError dumps in minified and dev Bun logs', () => {
        const minifiedDump = [
            'dugong hub starting...',
            '[Hub] Dry-run mode enabled: skipping external pollers and outbound wake timers',
            '[TaskOrchestrator] Failed to stop session s-1 2320 | ... class T1 extends Error{constructor(A,B){super(B==="handler-not-registered"?`RPC handler not registered: ${A}`:`RPC socket disconnected: ${A}`);this.name="RpcTargetMissingError";this.code=B;this.method=A}}',
            '                                                                                                                                                                                                                                                                                                 ^',
            'RpcTargetMissingError: RPC handler not registered: machine-1:stop-session',
            '      code: "handler-not-registered",',
            '    method: "machine-1:stop-session",',
            '',
            '      at rpcCall (/$bunfs/root/dugong:2320:1234)',
            '      at errorHandler (/$bunfs/root/dugong:2320:1500)',
            '',
            '108 |         super(reason === "handler-not-registered" ? `RPC handler not registered: ${method}` : `RPC socket disconnected: ${method}`)',
            '              ^',
            'RpcTargetMissingError: RPC socket disconnected: sess-2:abort',
            '      code: "socket-disconnected",',
            '    method: "sess-2:abort"',
            '      at new RpcTargetMissingError (/srv/dugong/hub/src/sync/rpcGateway.ts:108:9)',
            '[TaskOrchestrator] Stop session s-1 skipped (runner offline: handler-not-registered, machine-1:stop-session)',
            '[hub] Unhandled offline RPC (socket-disconnected): sess-2:abort',
            '[TaskPrSync] deliver to task-1 skipped (target offline: handler-not-registered, machine-1:spawn)'
        ].join('\n')

        expect(extractDryRunErrorLines(minifiedDump)).toEqual([])
    })

    it('still catches real runtime, SQLite, migration, and unhandled rejection errors even alongside RpcTargetMissingError', () => {
        const mixedLog = [
            '[TaskOrchestrator] Failed to stop session s-1 2320 | ... class T1 extends Error{this.name="RpcTargetMissingError"}',
            '                                                              ^',
            'RpcTargetMissingError: RPC handler not registered: m1:stop-session',
            '      at rpcCall (/$bunfs/root/dugong:2320:1234)',
            '',
            '[hub] Unhandled promise rejection: Error: database migration v58 failed',
            'SQLiteError: no such column: missing_col',
            'TypeError: undefined is not an object (evaluating "foo.bar")'
        ].join('\n')

        const found = extractDryRunErrorLines(mixedLog)
        expect(found).toEqual([
            '[hub] Unhandled promise rejection: Error: database migration v58 failed',
            'SQLiteError: no such column: missing_col',
            'TypeError: undefined is not an object (evaluating "foo.bar")'
        ])
    })

    it('does not let a minified line containing RpcTargetMissingError mask a real error thrown on that same line', () => {
        const sameMinifiedLine = [
            '2320 | ... class T1 extends Error{constructor(A,B){super(`RPC handler not registered: ${A}`);this.name="RpcTargetMissingError"}} function crash(){return bad.prop}',
            '                                                                                                                                                              ^',
            'TypeError: undefined is not an object (evaluating "bad.prop")',
            '      at crash (/$bunfs/root/dugong:2320:9999)'
        ].join('\n')

        const found = extractDryRunErrorLines(sameMinifiedLine)
        expect(found).toHaveLength(2)
        expect(found[0]).toContain('2320 |')
        expect(found[1]).toContain('TypeError: undefined is not an object')
    })
})

describe('sanitizeDryRunDatabase', () => {
    it('clears outbound and wake queues while keeping main production data intact', () => {
        const store = new Store(':memory:')
        const db = (store as unknown as { db: Database }).db

        const user = store.workspaceUsers.create({ namespace: 'default', name: 'Owner', paths: ['/repo'] })
        const leadTask = store.tasks.create({
            namespace: 'default',
            title: 'Goal lead',
            prompt: 'lead',
            workdir: '/repo',
            machineId: 'm1',
            isolation: 'simple',
            column: 'ready',
            spawn: { flavor: 'claude' }
        })
        const goal = store.taskGoals.create({
            namespace: 'default',
            workspaceUserId: user.id,
            title: 'Ship fix',
            machineId: 'm1',
            workdir: '/repo',
            spawn: { flavor: 'claude' },
            leadTaskId: leadTask.id
        })
        store.taskGoals.enqueueEvent(goal.id, 'pending wake event that should not fire during dry-run')
        store.taskGoals.addAsk(goal.id, { kind: 'ask', title: 'Keep me', detail: 'main ask' })
        store.push.addPushSubscription('default', { endpoint: 'https://push.example/sub', p256dh: 'p256', auth: 'auth' })
        const binding = store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: user.id,
            ilinkBotId: 'bot-1',
            ilinkUserId: 'wx-user-1',
            botToken: 'tok',
            baseUrl: 'https://ilink.example',
            cdnBaseUrl: 'https://cdn.example'
        })
        db.prepare(`
            INSERT INTO weixin_pending_alerts (id, binding_id, dedupe_key, title, body, created_at)
            VALUES ('a1', ?, 'k1', 'title', 'alert', 1)
        `).run(binding.id)
        db.prepare(`
            INSERT INTO weixin_active_turns (session_id, binding_id, after_seq, created_at)
            VALUES ('s1', ?, 0, 1)
        `).run(binding.id)
        store.deployRuns.enqueuePendingPull({
            url: 'https://github.com/ykz9527/dugong/pull/77',
            number: 77,
            mergeCommit: '7'.repeat(40)
        }, 1)
        store.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: user.id,
            kind: 'custom',
            severity: 'attention',
            title: 'Pending proposal',
            summary: 'Check queue',
            rationale: 'Transient dry-run proposal',
            action: { type: 'custom', instruction: 'check' }
        })
        store.assistantProposals.tryConsumeWake('default', user.id, 12, '2026-12-31', 'event', 1)

        const cleared = sanitizeDryRunDatabase(db)
        expect(cleared).toContain('task_goal_events')
        expect(cleared).toContain('push_subscriptions')
        expect(cleared).toContain('weixin_pending_alerts')
        expect(cleared).toContain('weixin_active_turns')
        expect(cleared).toContain('deploy_pending_pulls')
        expect(cleared).toContain('assistant_proposals')
        expect(cleared).toContain('assistant_proactive_state')

        // Transient wake/outbound queues are cleared.
        expect(store.taskGoals.goalIdsWithEvents()).toEqual([])
        expect((db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as { n: number }).n).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS n FROM weixin_pending_alerts').get() as { n: number }).n).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS n FROM weixin_active_turns').get() as { n: number }).n).toBe(0)
        expect(store.deployRuns.listPendingPulls()).toEqual([])
        expect(store.assistantProposals.listByUser('default', user.id)).toEqual([])
        expect(store.assistantProposals.getProactiveState('default', user.id)).toBeNull()

        // Main data remains untouched.
        expect(store.tasks.get(leadTask.id)?.title).toBe('Goal lead')
        expect(store.taskGoals.get(goal.id)?.title).toBe('Ship fix')
        expect(store.taskGoals.get(goal.id)?.asks).toHaveLength(1)
        expect(store.weixin.getById(binding.id)).not.toBeNull()
        store.close()
    })

    it('skips missing tables cleanly on minimal databases', () => {
        const db = new Database(':memory:')
        db.exec('CREATE TABLE task_goal_events (id INTEGER PRIMARY KEY, goal_id TEXT, text TEXT);')
        db.exec("INSERT INTO task_goal_events (goal_id, text) VALUES ('g1', 'wake');")
        expect(sanitizeDryRunDatabase(db)).toEqual(['task_goal_events'])
        expect((db.prepare('SELECT COUNT(*) AS n FROM task_goal_events').get() as { n: number }).n).toBe(0)
        db.close()
    })
})

describe('logUnhandledRejection', () => {
    it('downgrades RpcTargetMissingError to a single-line warning without dumping an error stack', () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        const error = spyOn(console, 'error').mockImplementation(() => {})
        try {
            logUnhandledRejection(new RpcTargetMissingError('m1:stop-session', 'handler-not-registered'))
            expect(error).not.toHaveBeenCalled()
            expect(warn).toHaveBeenCalledTimes(1)
            const line = String(warn.mock.calls[0]?.[0] ?? '')
            expect(line).toContain('handler-not-registered')
            expect(line).toContain('m1:stop-session')
            expect(extractDryRunErrorLines(line)).toEqual([])

            logUnhandledRejection(new Error('unexpected failure'))
            expect(error).toHaveBeenCalledTimes(1)
        } finally {
            warn.mockRestore()
            error.mockRestore()
        }
    })
})

describe('deploy read-only git calls', () => {
    it('passes --no-optional-locks when checking commit ancestry and works while index.lock exists', async () => {
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
        const repo = mkdtempSync(join(tmpdir(), 'dugong-deploy-git-'))
        const binDir = mkdtempSync(join(tmpdir(), 'dugong-deploy-shim-'))
        const logFile = join(binDir, 'git-args.log')
        const originalPath = process.env.PATH

        const runRealGit = (args: string[]) => execFileSync(realGit, args, {
            cwd: repo,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        }).trim()

        try {
            runRealGit(['init'])
            writeFileSync(join(repo, 'README.md'), 'v1\n')
            runRealGit(['add', 'README.md'])
            runRealGit(['commit', '-m', 'c1'])
            const firstSha = runRealGit(['rev-parse', 'HEAD'])

            writeFileSync(join(repo, 'README.md'), 'v2\n')
            runRealGit(['add', 'README.md'])
            runRealGit(['commit', '-m', 'c2'])
            const secondSha = runRealGit(['rev-parse', 'HEAD'])

            // Simulate concurrent index.lock in repo.
            writeFileSync(join(repo, '.git', 'index.lock'), '')

            const shimPath = join(binDir, 'git')
            writeFileSync(
                shimPath,
                `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
                'utf8'
            )
            chmodSync(shimPath, 0o755)
            process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`

            expect(await isCommitAncestorOfLive(repo, secondSha, firstSha)).toBe(true)
            expect(await isCommitAncestorOfLive(repo, firstSha, secondSha)).toBe(false)

            const lines = readFileSync(logFile, 'utf8').trim().split('\n')
            expect(lines.length).toBeGreaterThanOrEqual(6)
            for (const line of lines) {
                expect(line.startsWith('--no-optional-locks ')).toBe(true)
            }
        } finally {
            process.env.PATH = originalPath
            rmSync(repo, { recursive: true, force: true })
            rmSync(binDir, { recursive: true, force: true })
        }
    })
})

function setupSchemaDeployFixture(options: {
    liveSchema: number
    targetSchema: number
    dbSchema: number
}) {
    const dir = mkdtempSync(join(tmpdir(), 'dugong-deploy-schema-'))
    const originDir = join(dir, 'origin.git')
    const repoDir = join(dir, 'repo')
    const buildRoot = join(dir, 'builds')
    const backupDir = join(dir, 'backups')
    const dbPath = join(dir, 'dugong.db')
    const configPath = join(dir, 'deploy.json')
    const hubBinary = join(dir, 'dugong-live-bin')
    const envFile = join(dir, 'hub.env')
    const stateFile = join(dir, 'runner.state.json')
    const buildDir = join(buildRoot, 'dg-build-stale')
    const artifactPath = join(buildDir, 'dugong')

    mkdirSync(repoDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com'
    }
    const git = (args: string[], cwd: string = repoDir) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim()

    git(['init', '--bare', originDir], dir)
    git(['init', '-b', 'main'])
    git(['remote', 'add', 'origin', originDir])

    const storeIndexPath = join(repoDir, 'hub', 'src', 'store', 'index.ts')
    mkdirSync(join(repoDir, 'hub', 'src', 'store'), { recursive: true })
    writeFileSync(storeIndexPath, `export const SCHEMA_VERSION: number = ${options.liveSchema}\n`, 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'live commit'])
    const liveCommit = git(['rev-parse', 'HEAD'])

    writeFileSync(storeIndexPath, `export const SCHEMA_VERSION: number = ${options.targetSchema}\n// change\n`, 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'target commit'])
    const targetCommit = git(['rev-parse', 'HEAD'])
    git(['push', 'origin', 'main'])

    writeFileSync(hubBinary, 'live-binary-v1\n', 'utf8')
    writeFileSync(artifactPath, 'target-binary-v2\n', 'utf8')
    writeFileSync(envFile, '', 'utf8')
    const artifactSha = createHash('sha256').update('target-binary-v2\n').digest('hex')

    const store = new Store(dbPath)
    const internalDb = (store as unknown as { db: Database }).db
    internalDb.exec(`PRAGMA user_version = ${options.dbSchema}`)

    const healthServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
            if (new URL(req.url).pathname === '/health') {
                return Response.json({ status: 'ok', commit: liveCommit })
            }
            return new Response('not found', { status: 404 })
        }
    })

    const config = {
        repo: repoDir,
        branch: 'main',
        buildRoot,
        testTmpRoot: join(dir, 'tmp'),
        envFile,
        hub: {
            unit: 'dugong-test-hub.service',
            binary: hubBinary,
            url: `http://127.0.0.1:${healthServer.port}`,
            backupDir,
            minFreeGb: 0
        },
        runner: {
            unit: 'dugong-test-runner.service',
            stop: ['/bin/true'],
            stateFile
        }
    }
    writeFileSync(configPath, JSON.stringify(config), 'utf8')

    return {
        dir,
        dbPath,
        configPath,
        hubBinary,
        buildDir,
        artifactPath,
        artifactSha,
        liveCommit,
        targetCommit,
        store,
        cleanup() {
            healthServer.stop(true)
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    }
}

describe('deploy schema compatibility and rollback safeguards', () => {
    it('blocks deploy before swap and marks run failed when target commit schema is older than live DB', async () => {
        const olderSchema = SCHEMA_VERSION - 1
        const fixture = setupSchemaDeployFixture({
            liveSchema: olderSchema,
            targetSchema: olderSchema,
            dbSchema: SCHEMA_VERSION
        })
        const originalToken = process.env.CLI_API_TOKEN
        process.env.CLI_API_TOKEN = 'test-deploy-token'
        try {
            const run = fixture.store.deployRuns.create({
                reportIds: [],
                pulls: [{
                    url: 'https://github.com/ykz9527/dugong/pull/161',
                    number: 161,
                    mergeCommit: fixture.targetCommit
                }]
            })
            fixture.store.deployRuns.update(run.id, {
                commit: fixture.targetCommit,
                baseCommit: fixture.liveCommit,
                scope: 'hub',
                artifact: {
                    path: fixture.artifactPath,
                    sha256: fixture.artifactSha,
                    buildDir: fixture.buildDir
                }
            })
            expect(fixture.store.deployRuns.transition(run.id, ['checking'], 'ready')).toBe(true)
            expect(fixture.store.deployRuns.transition(run.id, ['ready'], 'deploying')).toBe(true)

            const code = await runDeployProcess([
                '--id', run.id,
                '--phase', 'deploy',
                '--db', fixture.dbPath,
                '--config', fixture.configPath
            ])

            expect(code).toBe(1)
            const updated = fixture.store.deployRuns.get(run.id)
            expect(updated?.status).toBe('failed')
            expect(updated?.error).toContain(`v${olderSchema}`)
            expect(updated?.error).toContain(`v${SCHEMA_VERSION}`)
            expect(updated?.steps.map((s) => s.key)).toEqual(['live-check', 'schema-check'])
            expect(updated?.steps[1]?.status).toBe('failed')
            // Live binary was never touched and stale build dir was cleaned up.
            expect(readFileSync(fixture.hubBinary, 'utf8')).toBe('live-binary-v1\n')
            expect(existsSync(fixture.buildDir)).toBe(false)
        } finally {
            if (originalToken === undefined) delete process.env.CLI_API_TOKEN
            else process.env.CLI_API_TOKEN = originalToken
            fixture.cleanup()
        }
    })

    it('hard-fails check phase on schema downgrade even when --force is passed', async () => {
        const olderSchema = SCHEMA_VERSION - 1
        const fixture = setupSchemaDeployFixture({
            liveSchema: olderSchema,
            targetSchema: olderSchema,
            dbSchema: SCHEMA_VERSION
        })
        const originalToken = process.env.CLI_API_TOKEN
        process.env.CLI_API_TOKEN = 'test-deploy-token'
        try {
            const run = fixture.store.deployRuns.create({
                reportIds: [],
                pulls: [{
                    url: 'https://github.com/ykz9527/dugong/pull/161',
                    number: 161,
                    mergeCommit: fixture.targetCommit
                }]
            })

            const code = await runDeployProcess([
                '--id', run.id,
                '--phase', 'check',
                '--db', fixture.dbPath,
                '--config', fixture.configPath,
                '--force'
            ])

            expect(code).toBe(1)
            const updated = fixture.store.deployRuns.get(run.id)
            expect(updated?.status).toBe('failed')
            expect(updated?.steps.at(-1)?.key).toBe('schema')
            expect(updated?.steps.at(-1)?.status).toBe('failed')
            expect(updated?.error).toContain(`v${olderSchema}`)
            expect(updated?.error).toContain(`v${SCHEMA_VERSION}`)
        } finally {
            if (originalToken === undefined) delete process.env.CLI_API_TOKEN
            else process.env.CLI_API_TOKEN = originalToken
            fixture.cleanup()
        }
    })

    it('refuses binary-only rollback when live DB has already migrated past backup binary schema', () => {
        const blocked = evaluateRollbackSchemaSafetyForTests(58, 57, '/var/backups/dugong-deploy-1234.db')
        expect(blocked.safe).toBe(false)
        if (!blocked.safe) {
            expect(blocked.message).toContain('v58')
            expect(blocked.message).toContain('v57')
            expect(blocked.message).toContain('/var/backups/dugong-deploy-1234.db')
        }

        expect(evaluateRollbackSchemaSafetyForTests(57, 57, '/var/backups/dugong.db')).toEqual({ safe: true })
        expect(evaluateRollbackSchemaSafetyForTests(58, null, null)).toEqual({ safe: true })
    })
})

describe('waitForHub startup diagnostics', () => {
    const baseConfig = DeployConfigSchema.parse({
        repo: '/tmp/repo',
        envFile: '/tmp/hub.env',
        hub: {
            unit: 'dugong-test-hub.service',
            binary: '/tmp/dugong-bin',
            url: 'http://127.0.0.1:3999',
            backupDir: '/tmp/backups'
        },
        runner: {
            unit: 'dugong-test-runner.service',
            stop: ['/bin/true'],
            stateFile: '/tmp/runner.state.json'
        }
    })

    it('fails fast with root cause when hub journal reports a deterministic schema mismatch after restart', async () => {
        let now = 10_000
        let healthCalls = 0
        await expect(waitForHubForTests(baseConfig, 'a'.repeat(40), 180_000, now, {
            nowFn: () => now,
            sleepFn: async (ms) => { now += ms },
            readHealthFn: async () => {
                healthCalls += 1
                return { ok: false, commit: null }
            },
            readJournalFn: async () => [
                'dugong hub starting...',
                '[Hub] DUGONG_LISTEN_PORT: 3008 (environment)',
                'Error: SQLite schema version mismatch for /tmp/dugong.db. Expected 57, found 58.'
            ].join('\n')
        })).rejects.toThrow(/Expected 57, found 58/)
        expect(healthCalls).toBeLessThan(10)
    })

    it('ignores fatal errors logged before the latest hub startup banner and succeeds once /health recovers', async () => {
        let now = 10_000
        let healthCalls = 0
        await expect(waitForHubForTests(baseConfig, null, 180_000, now, {
            nowFn: () => now,
            sleepFn: async (ms) => { now += ms },
            readHealthFn: async () => {
                healthCalls += 1
                return healthCalls >= 5 ? { ok: true, commit: 'a'.repeat(40) } : { ok: false, commit: null }
            },
            readJournalFn: async () => [
                'Error: SQLite schema version mismatch for /tmp/dugong.db. Expected 57, found 58.',
                'dugong hub starting...',
                '[Hub] DUGONG_LISTEN_PORT: 3008 (environment)'
            ].join('\n')
        })).resolves.toBeUndefined()
        expect(healthCalls).toBe(5)
    })

    it('attaches sanitized hub journal tail on timeout while stripping routine HTTP logs and redacting tokens', async () => {
        let now = 10_000
        let message = ''
        try {
            await waitForHubForTests(baseConfig, 'b'.repeat(40), 12_000, now, {
                nowFn: () => now,
                sleepFn: async (ms) => { now += ms },
                readHealthFn: async () => ({ ok: false, commit: null }),
                readJournalFn: async () => [
                    '<-- GET /api/events?token=super-secret-value&visibility=visible',
                    '--> GET /api/events?token=super-secret-value 200 5ms',
                    'dugong hub starting...',
                    'Error: listen EADDRINUSE 0.0.0.0:3008?token=leak123 Bearer secret-jwt'
                ].join('\n')
            })
        } catch (error) {
            message = error instanceof Error ? error.message : String(error)
        }
        expect(message).toContain('12 秒内 /health 没有恢复')
        expect(message).toContain('EADDRINUSE')
        expect(message).not.toContain('super-secret-value')
        expect(message).not.toContain('leak123')
        expect(message).not.toContain('secret-jwt')
        expect(message).toContain('[REDACTED]')
    })
})
