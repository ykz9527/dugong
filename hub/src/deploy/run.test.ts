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
    PRE_SWAP_DRY_RUN_MAX_AGE_MS,
    PreSwapProbeError,
    evaluatePreSwapProbeNeed,
    readUserVersionFromFile,
    runPreSwapStartupProbe
} from './preSwapProbe'
import {
    executeDeployRollbackForTests,
    extractDryRunErrorLines,
    isCommitAncestorOfLive,
    runDeployProcess,
    sanitizeDryRunDatabase
} from './run'
import { planRollbackStrategy, verifySqliteBackup } from './schemaRollback'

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

function writeFakeHubBinary(path: string, bodyJs: string): string {
    const bunBin = process.execPath
    const entryPath = `${path}.mjs`
    writeFileSync(entryPath, bodyJs, 'utf8')
    const script = `#!/bin/sh\nexec "${bunBin}" "${entryPath}" "$@"\n`
    writeFileSync(path, script, 'utf8')
    chmodSync(path, 0o755)
    return createHash('sha256').update(script).digest('hex')
}

describe('deploy pre-swap live startup probe', () => {
    it('decides accurately when to skip vs trigger the pre-swap probe', () => {
        const now = 1_000_000_000
        const freshSteps = [
            { key: 'schema', label: '检查数据库结构', status: 'ok' as const, startedAt: now - 1000, endedAt: now - 900, detail: `schema ${SCHEMA_VERSION}` },
            { key: 'dry-run', label: '在数据库副本上试运行', status: 'ok' as const, startedAt: now - 800, endedAt: now - 60_000, detail: 'ok' }
        ]

        expect(evaluatePreSwapProbeNeed({
            steps: freshSteps,
            baseCommit: 'a'.repeat(40),
            liveCommit: 'a'.repeat(40),
            liveDbVersion: SCHEMA_VERSION,
            targetSchemaVersion: SCHEMA_VERSION,
            nowMs: now
        })).toEqual({ run: false, reasons: [] })

        const stale = evaluatePreSwapProbeNeed({
            steps: [
                ...freshSteps.slice(0, 1),
                { key: 'dry-run', label: '在数据库副本上试运行', status: 'ok', startedAt: now - PRE_SWAP_DRY_RUN_MAX_AGE_MS - 120_000, endedAt: now - PRE_SWAP_DRY_RUN_MAX_AGE_MS - 60_000, detail: 'ok' }
            ],
            baseCommit: 'a'.repeat(40),
            liveCommit: 'a'.repeat(40),
            liveDbVersion: SCHEMA_VERSION,
            targetSchemaVersion: SCHEMA_VERSION,
            nowMs: now
        })
        expect(stale.run).toBe(true)
        expect(stale.reasons.some((r) => r.includes('dry-run'))).toBe(true)

        const drifted = evaluatePreSwapProbeNeed({
            steps: freshSteps,
            baseCommit: 'a'.repeat(40),
            liveCommit: 'b'.repeat(40),
            liveDbVersion: SCHEMA_VERSION + 1,
            targetSchemaVersion: SCHEMA_VERSION,
            nowMs: now
        })
        expect(drifted.run).toBe(true)
        expect(drifted.reasons.length).toBeGreaterThanOrEqual(3)
    })

    it('boots the candidate binary against an isolated DB copy, verifies /health and schema migration, and leaves backup untouched', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-preswap-ok-'))
        try {
            const priorSchema = SCHEMA_VERSION - 1
            const backupDb = join(dir, 'backup.db')
            const store = new Store(backupDb)
            const internalDb = (store as unknown as { db: Database }).db
            internalDb.exec(`PRAGMA user_version = ${priorSchema}`)
            store.close()

            const expectedCommit = 'c'.repeat(40)
            const fakeBin = join(dir, 'fake-dugong')
            writeFakeHubBinary(fakeBin, `
                const { Database } = require('bun:sqlite');
                const db = new Database(process.env.DB_PATH);
                db.exec('PRAGMA user_version = ${SCHEMA_VERSION}');
                db.close();
                Bun.serve({
                    hostname: process.env.DUGONG_LISTEN_HOST,
                    port: Number(process.env.DUGONG_LISTEN_PORT),
                    fetch(req) {
                        if (new URL(req.url).pathname === '/health') {
                            return Response.json({ status: 'ok', commit: '${expectedCommit}' });
                        }
                        return new Response('not found', { status: 404 });
                    }
                });
            `)

            const result = await runPreSwapStartupProbe({
                artifactPath: fakeBin,
                dbBackupPath: backupDb,
                expectedCommit,
                token: 'probe-token',
                buildRoot: dir,
                sanitizeDb: sanitizeDryRunDatabase,
                timeoutMs: 10_000,
                pollIntervalMs: 50
            })

            expect(result.commit).toBe(expectedCommit)
            expect(result.schemaBeforeProbe).toBe(priorSchema)
            expect(result.schemaAfterProbe).toBe(SCHEMA_VERSION)
            // Original backup DB was never modified by the probe.
            expect(readUserVersionFromFile(backupDb)).toBe(priorSchema)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('fails fast as non-retriable when candidate binary crashes on SQLite schema mismatch during pre-swap probe', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-preswap-fail-'))
        try {
            const backupDb = join(dir, 'backup.db')
            new Store(backupDb).close()

            const fakeBin = join(dir, 'fake-dugong-bad')
            writeFakeHubBinary(fakeBin, `
                console.error('Error: SQLite schema version mismatch for /tmp/probe.db. Expected ${SCHEMA_VERSION - 1}, found ${SCHEMA_VERSION}.');
                process.exit(1);
            `)

            let caught: unknown = null
            try {
                await runPreSwapStartupProbe({
                    artifactPath: fakeBin,
                    dbBackupPath: backupDb,
                    expectedCommit: 'd'.repeat(40),
                    token: 'probe-token',
                    buildRoot: dir,
                    sanitizeDb: sanitizeDryRunDatabase,
                    timeoutMs: 10_000,
                    pollIntervalMs: 50
                })
            } catch (error) {
                caught = error
            }

            expect(caught).toBeInstanceOf(PreSwapProbeError)
            const probeErr = caught as PreSwapProbeError
            expect(probeErr.nonRetriable).toBe(true)
            expect(probeErr.message).toContain('SQLite schema version mismatch')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('blocks deployPhase before swap-hub and leaves live binary untouched when pre-swap probe fails', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-preswap-e2e-'))
        const repoDir = join(dir, 'repo')
        const buildDir = join(dir, 'builds', 'dg-build-1')
        const backupDir = join(dir, 'backups')
        const dbPath = join(dir, 'dugong.db')
        const configPath = join(dir, 'deploy.json')
        const liveBinary = join(dir, 'live-dugong')
        const artifactPath = join(buildDir, 'dugong')
        const envFile = join(dir, 'hub.env')
        mkdirSync(join(repoDir, 'hub', 'src', 'store'), { recursive: true })
        mkdirSync(buildDir, { recursive: true })
        mkdirSync(backupDir, { recursive: true })

        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: 'test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
        const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', env: gitEnv }).trim()
        git(['init', '-b', 'main'])
        writeFileSync(join(repoDir, 'hub', 'src', 'store', 'index.ts'), `export const SCHEMA_VERSION: number = ${SCHEMA_VERSION}\n`, 'utf8')
        git(['add', '.'])
        git(['commit', '-m', 'live'])
        const liveCommit = git(['rev-parse', 'HEAD'])

        writeFileSync(join(repoDir, 'hub', 'src', 'store', 'index.ts'), `export const SCHEMA_VERSION: number = ${SCHEMA_VERSION}\n// v2\n`, 'utf8')
        git(['add', '.'])
        git(['commit', '-m', 'target'])
        const targetCommit = git(['rev-parse', 'HEAD'])

        writeFileSync(liveBinary, 'original-live-binary\n', 'utf8')
        writeFileSync(envFile, '', 'utf8')
        const artifactSha = writeFakeHubBinary(artifactPath, `
            console.error('Error: SQLite schema version mismatch for /tmp/probe.db. Expected ${SCHEMA_VERSION - 1}, found ${SCHEMA_VERSION}.');
            process.exit(1);
        `)

        const store = new Store(dbPath)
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

        const originalToken = process.env.CLI_API_TOKEN
        process.env.CLI_API_TOKEN = 'test-deploy-token'
        try {
            writeFileSync(configPath, JSON.stringify({
                repo: repoDir,
                branch: 'main',
                buildRoot: join(dir, 'builds'),
                testTmpRoot: join(dir, 'tmp'),
                envFile,
                hub: {
                    unit: 'dugong-test-hub.service',
                    binary: liveBinary,
                    url: `http://127.0.0.1:${healthServer.port}`,
                    backupDir,
                    minFreeGb: 0
                },
                runner: {
                    unit: 'dugong-test-runner.service',
                    stop: ['/bin/true'],
                    stateFile: join(dir, 'runner.state.json')
                }
            }), 'utf8')

            const run = store.deployRuns.create({
                reportIds: [],
                pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/183', number: 183, mergeCommit: targetCommit }]
            })
            store.deployRuns.update(run.id, {
                commit: targetCommit,
                baseCommit: liveCommit,
                scope: 'hub',
                artifact: { path: artifactPath, sha256: artifactSha, buildDir }
            })
            // Record a stale dry-run (> 15 min ago) so pre-swap-probe must trigger.
            store.deployRuns.setSteps(run.id, [{
                key: 'dry-run',
                label: '在数据库副本上试运行',
                status: 'ok',
                startedAt: Date.now() - 30 * 60_000,
                endedAt: Date.now() - 25 * 60_000,
                detail: 'ok'
            }])
            expect(store.deployRuns.transition(run.id, ['checking'], 'ready')).toBe(true)
            expect(store.deployRuns.transition(run.id, ['ready'], 'deploying')).toBe(true)

            const code = await runDeployProcess([
                '--id', run.id,
                '--phase', 'deploy',
                '--db', dbPath,
                '--config', configPath
            ])

            expect(code).toBe(1)
            const updated = store.deployRuns.get(run.id)
            expect(updated?.status).toBe('failed')
            expect(updated?.steps.map((s) => s.key)).toEqual(['dry-run', 'live-check', 'artifact', 'disk', 'backup', 'pre-swap-probe'])
            expect(updated?.steps.at(-1)?.status).toBe('failed')
            expect(readFileSync(liveBinary, 'utf8')).toBe('original-live-binary\n')
            expect(existsSync(buildDir)).toBe(false)
        } finally {
            if (originalToken === undefined) delete process.env.CLI_API_TOKEN
            else process.env.CLI_API_TOKEN = originalToken
            healthServer.stop(true)
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('deploy atomic schema rollback closed loop', () => {
    it('selects binary-only, binary-and-db, or unsafe strategy accurately', () => {
        expect(planRollbackStrategy({
            schemaBefore: 57,
            schemaAfter: 57,
            backupBinarySchema: 57,
            dbBackupPath: '/tmp/dugong-deploy-1.db'
        })).toEqual({ mode: 'binary-only' })

        expect(planRollbackStrategy({
            schemaBefore: 57,
            schemaAfter: 58,
            backupBinarySchema: 57,
            dbBackupPath: '/tmp/dugong-deploy-1.db'
        })).toEqual({
            mode: 'binary-and-db',
            dbBackupPath: '/tmp/dugong-deploy-1.db',
            fromSchema: 58,
            toSchema: 57
        })

        const unsafe = planRollbackStrategy({
            schemaBefore: 58,
            schemaAfter: 58,
            backupBinarySchema: 57,
            dbBackupPath: '/tmp/dugong-deploy-1.db'
        })
        expect(unsafe.mode).toBe('unsafe')
    })

    it('atomically restores the pre-swap DB backup and old binary after a failed schema upgrade while preserving the failed DB copy', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-atomic-rollback-'))
        try {
            const backupDir = join(dir, 'backups')
            mkdirSync(backupDir, { recursive: true })
            const dbPath = join(dir, 'dugong.db')
            const liveBinary = join(dir, 'dugong-live')
            const hubBackup = `${liveBinary}.bak-deploy-roll1234`
            const dbBackupPath = join(backupDir, 'dugong-deploy-roll1234.db')

            writeFileSync(hubBackup, 'old-binary-v57\n', 'utf8')
            writeFileSync(liveBinary, 'broken-binary-v58\n', 'utf8')

            const schemaBefore = SCHEMA_VERSION - 1
            const schemaAfter = SCHEMA_VERSION

            // 1. Seed pre-swap DB at v(V) with an active deploying run and baseline row.
            const store = new Store(dbPath)
            const run = store.deployRuns.create({
                reportIds: [],
                pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/184', number: 184, mergeCommit: 'e'.repeat(40) }]
            })
            store.deployRuns.transition(run.id, ['checking'], 'ready')
            store.deployRuns.transition(run.id, ['ready'], 'deploying')
            const baselineUser = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/home/user/alice'] })
            const internalDb = (store as unknown as { db: Database }).db
            internalDb.exec(`PRAGMA user_version = ${schemaBefore}`)
            internalDb.exec(`VACUUM INTO '${dbBackupPath.replace(/'/g, "''")}'`)

            // 2. Simulate new binary migrating live DB to v(V+1) and writing a post-upgrade row in WAL mode.
            store.workspaceUsers.create({ namespace: 'default', name: 'post-upgrade-user', paths: ['/home/user/post'] })
            internalDb.exec(`PRAGMA user_version = ${schemaAfter}`)
            store.close()

            const config = DeployConfigSchema.parse({
                repo: dir,
                envFile: join(dir, 'hub.env'),
                hub: {
                    unit: 'dugong-test-hub.service',
                    binary: liveBinary,
                    url: 'http://127.0.0.1:3999',
                    backupDir
                },
                runner: {
                    unit: 'dugong-test-runner.service',
                    stop: ['/bin/true'],
                    stateFile: join(dir, 'runner.state.json')
                }
            })

            const events: string[] = []
            const result = await executeDeployRollbackForTests({
                config,
                dbPath,
                runId: run.id,
                hubBackup,
                dbBackupPath,
                schemaBefore,
                backupBinarySchema: schemaBefore,
                tag: 'deploy-roll1234'
            }, {
                stopHubAndRunnerFn: async () => { events.push('stop-hub-and-runner') },
                startHubAndRunnerFn: async () => {
                    events.push('start-hub-and-runner')
                    // At hub start time, both DB and binary must already be restored!
                    expect(readUserVersionFromFile(dbPath)).toBe(schemaBefore)
                    expect(readFileSync(liveBinary, 'utf8')).toBe('old-binary-v57\n')
                },
                waitForHubFn: async () => { events.push('wait-for-hub') }
            })

            expect(events).toEqual(['stop-hub-and-runner', 'start-hub-and-runner', 'wait-for-hub'])
            expect(result.detail).toContain(`从 v${schemaAfter} 恢复至停服前备份 v${schemaBefore}`)

            // Live DB is back at v(V) with baseline data and clean WAL/SHM, AND records the rollback step.
            expect(readUserVersionFromFile(dbPath)).toBe(schemaBefore)
            const restoredDb = new Database(dbPath, { readonly: true })
            try {
                const users = restoredDb.prepare('SELECT name FROM workspace_users ORDER BY name').all() as Array<{ name: string }>
                expect(users.map((u) => u.name)).toEqual([baselineUser.name])
                const runRow = restoredDb.prepare('SELECT steps FROM deploy_runs WHERE id = ?').get(run.id) as { steps: string } | null
                expect(runRow?.steps).toContain('"key":"rollback"')
            } finally {
                restoredDb.close()
            }

            // Failed v(V+1) forensic copy is preserved intact with post-upgrade data for post-mortem.
            const failedCopyPath = join(backupDir, `dugong-deploy-roll1234-failed-v${schemaAfter}.db`)
            expect(await verifySqliteBackup(failedCopyPath, schemaAfter)).toEqual({ ok: true, schemaVersion: schemaAfter })
            const failedDb = new Database(failedCopyPath, { readonly: true })
            try {
                const users = failedDb.prepare('SELECT name FROM workspace_users ORDER BY name').all() as Array<{ name: string }>
                expect(users.map((u) => u.name)).toContain('post-upgrade-user')
            } finally {
                failedDb.close()
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('refuses atomic DB rollback when the pre-swap backup is corrupted without modifying the live DB or binary', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-corrupt-rollback-'))
        try {
            const backupDir = join(dir, 'backups')
            mkdirSync(backupDir, { recursive: true })
            const dbPath = join(dir, 'dugong.db')
            const liveBinary = join(dir, 'dugong-live')
            const hubBackup = `${liveBinary}.bak-deploy-bad12345`
            const corruptBackupPath = join(backupDir, 'dugong-deploy-bad12345.db')

            writeFileSync(hubBackup, 'old-binary-v57\n', 'utf8')
            writeFileSync(liveBinary, 'broken-binary-v58\n', 'utf8')
            writeFileSync(corruptBackupPath, 'not-a-valid-sqlite-file', 'utf8')

            const store = new Store(dbPath)
            const run = store.deployRuns.create({
                reportIds: [],
                pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/185', number: 185, mergeCommit: 'f'.repeat(40) }]
            })
            store.close()

            const config = DeployConfigSchema.parse({
                repo: dir,
                envFile: join(dir, 'hub.env'),
                hub: {
                    unit: 'dugong-test-hub.service',
                    binary: liveBinary,
                    url: 'http://127.0.0.1:3999',
                    backupDir
                },
                runner: {
                    unit: 'dugong-test-runner.service',
                    stop: ['/bin/true'],
                    stateFile: join(dir, 'runner.state.json')
                }
            })

            let stopCalled = false
            await expect(executeDeployRollbackForTests({
                config,
                dbPath,
                runId: run.id,
                hubBackup,
                dbBackupPath: corruptBackupPath,
                schemaBefore: SCHEMA_VERSION - 1,
                backupBinarySchema: SCHEMA_VERSION - 1,
                tag: 'deploy-bad12345'
            }, {
                stopHubAndRunnerFn: async () => { stopCalled = true }
            })).rejects.toThrow(/备份数据库/)

            expect(stopCalled).toBe(false)
            expect(readFileSync(liveBinary, 'utf8')).toBe('broken-binary-v58\n')
            expect(readUserVersionFromFile(dbPath)).toBe(SCHEMA_VERSION)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('awaits async atomic binary replacement during binary-only rollback without leaving .new temp files', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-binonly-rollback-'))
        try {
            const backupDir = join(dir, 'backups')
            mkdirSync(backupDir, { recursive: true })
            const dbPath = join(dir, 'dugong.db')
            const liveBinary = join(dir, 'dugong-live')
            const hubBackup = `${liveBinary}.bak-deploy-bin12345`

            writeFileSync(hubBackup, 'known-good-binary\n', 'utf8')
            writeFileSync(liveBinary, 'bad-new-binary\n', 'utf8')
            writeFileSync(`${liveBinary}.new`, 'stale-temp-file\n', 'utf8')

            const store = new Store(dbPath)
            const run = store.deployRuns.create({
                reportIds: [],
                pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/194', number: 194, mergeCommit: '9'.repeat(40) }]
            })
            store.close()

            const config = DeployConfigSchema.parse({
                repo: dir,
                envFile: join(dir, 'hub.env'),
                hub: {
                    unit: 'dugong-test-hub.service',
                    binary: liveBinary,
                    url: 'http://127.0.0.1:3999',
                    backupDir
                },
                runner: {
                    unit: 'dugong-test-runner.service',
                    stop: ['/bin/true'],
                    stateFile: join(dir, 'runner.state.json')
                }
            })

            let binaryContentAfterInstall = ''
            const result = await executeDeployRollbackForTests({
                config,
                dbPath,
                runId: run.id,
                hubBackup,
                dbBackupPath: null,
                schemaBefore: SCHEMA_VERSION,
                backupBinarySchema: SCHEMA_VERSION,
                tag: 'deploy-bin12345'
            }, {
                swapHubFn: async (_cfg, install) => {
                    await install()
                    binaryContentAfterInstall = readFileSync(liveBinary, 'utf8')
                },
                waitForHubFn: async () => {}
            })

            expect(result.detail).toBe('只回滚程序，数据库不动')
            expect(binaryContentAfterInstall).toBe('known-good-binary\n')
            expect(readFileSync(liveBinary, 'utf8')).toBe('known-good-binary\n')
            expect(existsSync(`${liveBinary}.new`)).toBe(false)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
