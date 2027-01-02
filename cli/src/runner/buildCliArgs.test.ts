import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    buildCliArgs,
    buildSpawnChildEnv,
    classifyRecoveredProcessGeneration,
    createSpawnDeduplicator,
    recoverSpawnDedupe,
    releaseRecoveredSpawnDedupe,
    resolveRunnerAccountLaunchEnvForTests,
    resolveRunnerProjectSecretEnvForTests
} from './run'
import { bindSecret, clearSecretCache } from './secretResolver'
import { addManagedAccount, MANAGED_ACCOUNT_ID_ENV, recordAccountCooldown, setActiveAccount } from '@/agent/accountPool'
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv'

describe('buildCliArgs', () => {
    it('marks a task assistant spawn and passes its directories (claude, codex and agy)', () => {
        const options = {
            directory: '/home/u/.hapi/assistant/wu-1',
            assistant: { workspaceUserId: 'wu-1', addDirs: ['/home/u/a', '/home/u/b'] }
        }
        const flags = '--dugong-role assistant --dugong-workspace-user wu-1 --dugong-add-dir /home/u/a --dugong-add-dir /home/u/b'
        expect(buildCliArgs('claude', options).join(' ')).toContain(flags)
        expect(buildCliArgs('codex', options).join(' ')).toContain(flags)
        expect(buildCliArgs('agy', options).join(' ')).toContain(flags)
        expect(buildCliArgs('cursor', options)).not.toContain('--dugong-role')
    })

    it('forwards --dugong-sandbox bugfix for both claude and agy', () => {
        expect(buildCliArgs('claude', { directory: '/tmp/wt', sandbox: 'bugfix' })).toEqual(
            expect.arrayContaining(['--dugong-sandbox', 'bugfix'])
        )
        const agyArgs = buildCliArgs('agy', {
            directory: '/tmp/wt',
            sandbox: 'bugfix',
            permissionMode: 'always-proceed',
            model: 'gemini-4-neon-high'
        })
        expect(agyArgs).toEqual(expect.arrayContaining([
            'agy', '--permission-mode', 'always-proceed', '--model', 'gemini-4-neon-high', '--dugong-sandbox', 'bugfix'
        ]))
    })

    it('sets DUGONG_PILOT_HANDOFF and DUGONG_TASK_MEMORY_INDEX strictly for regular pilot spawns and strips ambient values otherwise', () => {
        const pilotEnv = buildSpawnChildEnv({ PATH: '/bin' }, undefined, {
            pilotHandoff: true,
            taskMemoryIndex: '- [repo] no-rgba — Use design tokens'
        })
        expect(pilotEnv.DUGONG_PILOT_HANDOFF).toBe('1')
        expect(pilotEnv.DUGONG_TASK_MEMORY_INDEX).toBe('- [repo] no-rgba — Use design tokens')

        const regularEnv = buildSpawnChildEnv(
            { PATH: '/bin', DUGONG_PILOT_HANDOFF: '1', DUGONG_TASK_MEMORY_INDEX: 'stale' },
            undefined,
            {}
        )
        expect(regularEnv.DUGONG_PILOT_HANDOFF).toBeUndefined()
        expect(regularEnv.DUGONG_TASK_MEMORY_INDEX).toBeUndefined()

        const assistantEnv = buildSpawnChildEnv({ PATH: '/bin' }, undefined, {
            pilotHandoff: true,
            taskMemoryIndex: '- [repo] no-rgba — Use design tokens',
            assistant: { workspaceUserId: 'wu-1', addDirs: [] }
        })
        expect(assistantEnv.DUGONG_PILOT_HANDOFF).toBeUndefined()
        expect(assistantEnv.DUGONG_TASK_MEMORY_INDEX).toBeUndefined()

        const sandboxEnv = buildSpawnChildEnv({ PATH: '/bin' }, undefined, {
            pilotHandoff: true,
            taskMemoryIndex: '- [repo] no-rgba — Use design tokens',
            sandbox: 'bugfix'
        })
        expect(sandboxEnv.DUGONG_PILOT_HANDOFF).toBeUndefined()
        expect(sandboxEnv.DUGONG_TASK_MEMORY_INDEX).toBeUndefined()
    })

    it('marks a goal lead with DUGONG_GOAL_LEAD only, and strips an inherited one', () => {
        const leadEnv = buildSpawnChildEnv({ PATH: '/bin' }, undefined, { goalLead: 'g-1', pilotHandoff: true, taskMemoryIndex: 'x' })
        expect(leadEnv.DUGONG_GOAL_LEAD).toBe('g-1')
        expect(leadEnv.DUGONG_PILOT_HANDOFF).toBeUndefined()
        expect(leadEnv.DUGONG_TASK_MEMORY_INDEX).toBeUndefined()
        // A card the lead spawns must not inherit the lead's tools.
        const cardEnv = buildSpawnChildEnv({ PATH: '/bin', DUGONG_GOAL_LEAD: 'g-1' }, undefined, { pilotHandoff: true })
        expect(cardEnv.DUGONG_GOAL_LEAD).toBeUndefined()
        expect(cardEnv.DUGONG_PILOT_HANDOFF).toBe('1')
    })

    it('strips host hub production management vars from runner child env while keeping wrapper essentials', () => {
        const hostEnv: NodeJS.ProcessEnv = {
            PATH: '/usr/bin',
            HOME: '/home/user',
            DUGONG_HOME: '/home/user/.dugong-prod',
            DUGONG_API_URL: 'http://127.0.0.1:3008',
            CLI_API_TOKEN: 'runner-token',
            DUGONG_RUNNER_HTTP_TIMEOUT: '30000',
            DB_PATH: '/home/user/.dugong-prod/dugong.db',
            HAPI_HOME: '/home/user/.hapi',
            PITWALL_HOME: '/home/user/.legacy-home',
            DUGONG_DEPLOY_CONFIG: '/home/user/deploy.json',
            DUGONG_BUG_INTAKE_TOKEN: 'intake-secret',
            DUGONG_BUG_ADMINS: 'admin',
            DUGONG_BUGFIX_REPO: '/home/user/repo',
            DUGONG_BUGFIX_GIT_NAME: 'dugong-bot',
            DUGONG_BUGFIX_SANDBOX_RO: '/opt/tools',
            DUGONG_LISTEN_PORT: '3008',
            DUGONG_LISTEN_HOST: '0.0.0.0',
            DUGONG_PUBLIC_URL: 'https://dugong.example',
            TELEGRAM_BOT_TOKEN: 'tg-secret',
            SERVERCHAN_SENDKEY: 'sc-secret',
            DUGONG_RUNNER_SUPERVISED: '1',
            DUGONG_RUNNER_HANDOFF_FROM_PID: '42',
            DUGONG_PILOT_USERS: 'admin'
        }

        const sessionEnv = buildSpawnChildEnv(hostEnv, { DUGONG_WORKTREE_BRANCH: 'feat/x' }, { pilotHandoff: true })
        // Wrapper still needs DUGONG_HOME and hub connection config to talk to the runner & hub.
        expect(sessionEnv.DUGONG_HOME).toBe('/home/user/.dugong-prod')
        expect(sessionEnv.DUGONG_API_URL).toBe('http://127.0.0.1:3008')
        expect(sessionEnv.CLI_API_TOKEN).toBe('runner-token')
        expect(sessionEnv.DUGONG_RUNNER_HTTP_TIMEOUT).toBe('30000')
        expect(sessionEnv.DUGONG_WORKTREE_BRANCH).toBe('feat/x')
        expect(sessionEnv.DUGONG_PILOT_HANDOFF).toBe('1')

        // Host hub database/deploy/bug-intake/listen/push/legacy/daemon-only vars are stripped.
        for (const key of [
            'DB_PATH',
            'HAPI_HOME',
            'PITWALL_HOME',
            'DUGONG_DEPLOY_CONFIG',
            'DUGONG_BUG_INTAKE_TOKEN',
            'DUGONG_BUG_ADMINS',
            'DUGONG_BUGFIX_REPO',
            'DUGONG_BUGFIX_GIT_NAME',
            'DUGONG_BUGFIX_SANDBOX_RO',
            'DUGONG_LISTEN_PORT',
            'DUGONG_LISTEN_HOST',
            'DUGONG_PUBLIC_URL',
            'TELEGRAM_BOT_TOKEN',
            'SERVERCHAN_SENDKEY',
            'DUGONG_RUNNER_SUPERVISED',
            'DUGONG_RUNNER_HANDOFF_FROM_PID',
            'DUGONG_PILOT_USERS'
        ]) {
            expect(sessionEnv[key]).toBeUndefined()
        }

        // Bugfix sandbox wrapper retains only the explicit sandbox setup keys, never hub repo/tokens.
        const bugfixEnv = buildSpawnChildEnv(hostEnv, undefined, { sandbox: 'bugfix' })
        expect(bugfixEnv.DUGONG_BUGFIX_GIT_NAME).toBe('dugong-bot')
        expect(bugfixEnv.DUGONG_BUGFIX_SANDBOX_RO).toBe('/opt/tools')
        expect(bugfixEnv.DUGONG_BUGFIX_REPO).toBeUndefined()
        expect(bugfixEnv.DUGONG_BUG_INTAKE_TOKEN).toBeUndefined()
        expect(bugfixEnv.DB_PATH).toBeUndefined()

        // Tier-2 agent child sanitization strips DUGONG_HOME and wrapper directives so agent shells
        // running tests never inherit host production home/DB paths.
        const agentEnv = sanitizeAgentChildEnv({
            ...sessionEnv,
            DUGONG_SESSION_ID: 'sess-123',
            DUGONG_GOAL_LEAD: 'lead-secret',
            CODEX_HOME: '/tmp/codex-home'
        })
        expect(agentEnv.DUGONG_HOME).toBeUndefined()
        expect(agentEnv.DB_PATH).toBeUndefined()
        expect(agentEnv.DUGONG_GOAL_LEAD).toBeUndefined()
        expect(agentEnv.DUGONG_PILOT_HANDOFF).toBeUndefined()
        expect(agentEnv.DUGONG_RUNNER_HTTP_TIMEOUT).toBeUndefined()
        expect(agentEnv.DUGONG_API_URL).toBe('http://127.0.0.1:3008')
        expect(agentEnv.CLI_API_TOKEN).toBe('runner-token')
        expect(agentEnv.DUGONG_SESSION_ID).toBe('sess-123')
        expect(agentEnv.DUGONG_WORKTREE_BRANCH).toBe('feat/x')
        expect(agentEnv.CODEX_HOME).toBe('/tmp/codex-home')
    })

    it('adds --permission-mode for valid permission mode', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'bypassPermissions',
        })
        expect(args).toContain('--permission-mode')
        expect(args).toContain('bypassPermissions')
        expect(args).not.toContain('--yolo')
    })

    it('ignores invalid permission mode and falls back to --yolo', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'not-a-real-mode',
        }, true)
        expect(args).not.toContain('--permission-mode')
        expect(args).toContain('--yolo')
    })

    it('ignores invalid permission mode without yolo fallback', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'not-a-real-mode',
        })
        expect(args).not.toContain('--permission-mode')
        expect(args).not.toContain('--yolo')
    })

    it('prefers --permission-mode over --yolo when both present', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp',
            permissionMode: 'yolo',
        }, true)
        expect(args).toContain('--permission-mode')
        expect(args).toContain('yolo')
        // --yolo flag should NOT be added when --permission-mode is used
        const permIdx = args.indexOf('--permission-mode')
        const yoloIdx = args.indexOf('--yolo')
        expect(yoloIdx).toBe(-1)
    })

    it('throws for the removed gemini agent (no longer launchable)', () => {
        expect(() => buildCliArgs('gemini', { directory: '/tmp' })).toThrow(/no longer supported/)
    })

    it('adds --yolo when no permissionMode and yolo is true', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
        }, true)
        expect(args).toContain('--yolo')
        expect(args).not.toContain('--permission-mode')
    })

    it('passes --model through for opencode (mid-session model change support)', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            model: 'ollama/exaone:4.5-33b-q8',
        })
        expect(args).toContain('--model')
        expect(args).toContain('ollama/exaone:4.5-33b-q8')
    })



    it('passes --model-reasoning-effort through for opencode', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            modelReasoningEffort: 'high',
        })
        expect(args).toContain('--model-reasoning-effort')
        expect(args).toContain('high')
    })

    it('passes --service-tier through for codex (resume preserves Fast/Standard)', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            serviceTier: 'fast',
        })
        expect(args).toContain('--service-tier')
        expect(args).toContain('fast')
    })

    it('passes --collaboration-mode through for codex Plan mode', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            collaborationMode: 'plan',
        })
        expect(args).toContain('--collaboration-mode')
        expect(args).toContain('plan')
    })

    it('omits --collaboration-mode for default collaboration mode', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            collaborationMode: 'default',
        })
        expect(args).not.toContain('--collaboration-mode')
    })

    it('does not pass --service-tier for non-codex agents', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            serviceTier: 'fast',
        })
        expect(args).not.toContain('--service-tier')
    })

    it('passes existing Hapi session id separately from Codex resume thread', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            resumeSessionId: 'codex-thread-1',
            existingSessionId: 'hapi-session-1',
            model: 'gpt-5.5',
            modelReasoningEffort: 'low',
        })
        expect(args).toEqual([
            'codex',
            'resume',
            'codex-thread-1',
            '--hapi-starting-mode',
            'remote',
            '--started-by',
            'runner',
            '--existing-session-id',
            'hapi-session-1',
            '--model',
            'gpt-5.5',
            '--model-reasoning-effort',
            'low',
        ])
    })



    it('passes the preallocated HAPI id to OpenCode without resuming its native session', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            existingSessionId: 'fresh-hapi-session',
        })

        expect(args).toContain('--existing-session-id')
        expect(args).toContain('fresh-hapi-session')
        expect(args).not.toContain('--resume')
    })

    it('passes the existing HAPI row id when resuming OpenCode', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            resumeSessionId: 'opencode-session-1',
            existingSessionId: 'hapi-session-1',
        })
        expect(args).toContain('--resume')
        expect(args).toContain('opencode-session-1')
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-session-1')
        expect(args).not.toContain('--hapi-session-id')
    })

    it('passes --existing-session-id for cursor resume when sessionId is set (#991)', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp',
            resumeSessionId: 'cursor-csid-1',
            sessionId: 'hapi-session-991',
        })
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-session-991')
        expect(args).toContain('--resume')
        expect(args).toContain('cursor-csid-1')
    })

    it('does not pass --collaboration-mode for non-codex agents', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            collaborationMode: 'plan',
        })
        expect(args).not.toContain('--collaboration-mode')
    })

    it('validates all known permission modes', () => {
        for (const mode of ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'ask', 'debug', 'autoReview', 'read-only', 'safe-yolo', 'yolo']) {
            const args = buildCliArgs('claude', {
                directory: '/tmp',
                permissionMode: mode,
            })
            expect(args).toContain('--permission-mode')
            expect(args).toContain(mode)
        }
    })

    it('passes --cursor-worktree for cursor worktree sessions', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
            worktreeName: 'feature-x',
        })
        expect(args).toContain('--cursor-worktree')
        expect(args).toContain('feature-x')
    })

    it('passes bare --cursor-worktree when name is omitted', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
        })
        expect(args).toContain('--cursor-worktree')
        expect(args[args.length - 1]).toBe('--cursor-worktree')
    })

    it('skips --cursor-worktree when directory is already a linked git worktree', () => {
        const main = mkdtempSync(join(tmpdir(), 'hapi-cliargs-main-'))
        const linkedParent = mkdtempSync(join(tmpdir(), 'hapi-cliargs-wt-'))
        const linked = join(linkedParent, 'feature')
        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: 'test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
        const git = (cwd: string, args: string[]) => {
            execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], env: gitEnv })
        }
        try {
            git(main, ['init'])
            writeFileSync(join(main, 'README'), 'x\n')
            git(main, ['add', 'README'])
            git(main, ['commit', '-m', 'init'])
            git(main, ['worktree', 'add', '-b', 'feature', linked])

            const args = buildCliArgs('cursor', {
                directory: linked,
                sessionType: 'worktree',
                worktreeName: 'should-not-appear',
            })
            expect(args).not.toContain('--cursor-worktree')
            expect(args).not.toContain('should-not-appear')
        } finally {
            rmSync(linkedParent, { recursive: true, force: true })
            rmSync(main, { recursive: true, force: true })
        }
    })

    it('does not pass --cursor-worktree for non-cursor worktree sessions', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
            worktreeName: 'feature-x',
        })
        expect(args).not.toContain('--cursor-worktree')
    })

    it('uses --session-id for pi resume (not --resume)', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            resumeSessionId: 'some-pi-session-id',
        })
        expect(args).not.toContain('--resume')
        expect(args).toContain('--session-id')
        expect(args).toContain('some-pi-session-id')
        expect(args[0]).toBe('pi')
    })

    it('reuses the original HAPI row for Pi native resume', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            resumeSessionId: 'pi-native-session-1',
            existingSessionId: 'hapi-session-pi-1',
        })

        expect(args).toContain('--session-id')
        expect(args).toContain('pi-native-session-1')
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-session-pi-1')
    })

    it('still passes --resume for claude when resumeSessionId is provided', () => {
        // Guard against accidentally swallowing claude's --resume when
        // the pi branch was added.
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            resumeSessionId: 'some-claude-session-id',
        })
        expect(args).toContain('--resume')
        expect(args).toContain('some-claude-session-id')
    })

    it('passes --fork-session and --existing-session-id for Claude message-level fork', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            resumeSessionId: 'claude-source-id',
            existingSessionId: 'hapi-child-id',
            forkSession: true,
        })
        expect(args).toContain('--resume')
        expect(args).toContain('claude-source-id')
        expect(args).toContain('--fork-session')
        expect(args.indexOf('--fork-session')).toBeGreaterThan(args.indexOf('--resume'))
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-child-id')
    })

    it('passes --effort for pi agent', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            effort: 'high',
        })
        expect(args).toContain('--effort')
        expect(args).toContain('high')
    })

    it('passes --effort for claude agent', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            effort: 'high',
        })
        expect(args).toContain('--effort')
        expect(args).toContain('high')
    })

    it('builds Grok runner resume, model, effort, and permission arguments', () => {
        const args = buildCliArgs('grok', {
            directory: '/tmp',
            resumeSessionId: 'grok-session-1',
            model: 'grok-4.5',
            effort: 'low',
            permissionMode: 'plan'
        })

        expect(args).toEqual([
            'grok',
            '--resume', 'grok-session-1',
            '--hapi-starting-mode', 'remote',
            '--started-by', 'runner',
            '--model', 'grok-4.5',
            '--effort', 'low',
            '--permission-mode', 'plan'
        ])
    })
    it('emits --existing-session-id for agy reopen', () => {
        const args = buildCliArgs('agy', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
        })
        expect(args).toContain('--existing-session-id')
        expect(args[args.indexOf('--existing-session-id') + 1]).toBe('existing-hub-id')
        expect(args).not.toContain('--hapi-session-id')
    })

    it('builds a remote DSH ACP runner command without unsupported policy flags', () => {
        const args = buildCliArgs('dsh', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
            permissionMode: 'read-only'
        }, true)
        expect(args).toEqual([
            'dsh',
            '--hapi-starting-mode', 'remote',
            '--started-by', 'runner',
            '--existing-session-id', 'existing-hub-id'
        ])
    })

    it('does not emit --hapi-session-id for a non-pty flavor', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
        })
        expect(args).not.toContain('--hapi-session-id')
    })

})


describe('createSpawnDeduplicator', () => {
    it('rehydrates a live child after runner restart without spawning again', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'duplicate' }
        })

        dedupe.recoverChild('fresh-hapi-session', {
            type: 'error',
            errorMessage: 'Session fresh-hapi-session is still starting'
        })

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })).resolves.toEqual({
            type: 'error', errorMessage: 'Session fresh-hapi-session is still starting'
        })
        expect(calls).toBe(0)
    })

    it('shares an in-flight spawn and its successful result while the child is alive', async () => {
        let calls = 0
        let resolveSpawn: ((result: { type: 'success'; sessionId: string }) => void) | undefined
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return await new Promise<{ type: 'success'; sessionId: string }>((resolve) => {
                resolveSpawn = resolve
            })
        })

        const first = dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })
        const concurrentRetry = dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })
        expect(calls).toBe(1)
        resolveSpawn?.({ type: 'success', sessionId: 'fresh-hapi-session' })
        await expect(first).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        await expect(concurrentRetry).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })).resolves.toEqual({
            type: 'success', sessionId: 'fresh-hapi-session'
        })
        expect(calls).toBe(1)
    })

    it('retries immediately when spawning fails before a child PID is registered', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'error' as const, errorMessage: 'Failed to spawn HAPI process - no PID returned' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Failed to spawn HAPI process - no PID returned' })
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Failed to spawn HAPI process - no PID returned' })

        expect(calls).toBe(2)
    })

    it('keeps a timed-out child deduped until the runner observes its exit', async () => {
        let calls = 0
        let dedupe!: ReturnType<typeof createSpawnDeduplicator>
        dedupe = createSpawnDeduplicator(async (options) => {
            calls += 1
            dedupe.markChildAlive(options.existingSessionId!)
            return { type: 'error' as const, errorMessage: 'Session webhook timeout' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        expect(calls).toBe(1)

        dedupe.onChildExited('fresh-hapi-session')
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        expect(calls).toBe(2)
    })

    it('keeps a stopped child deduped until the runner observes its exit', async () => {
        let calls = 0
        let dedupe!: ReturnType<typeof createSpawnDeduplicator>
        dedupe = createSpawnDeduplicator(async (options) => {
            calls += 1
            dedupe.markChildAlive(options.existingSessionId!)
            return { type: 'success' as const, sessionId: 'fresh-hapi-session' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })

        // stopSession() has only requested termination; the child can still be alive.
        dedupe.markChildStopping('fresh-hapi-session')
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        expect(calls).toBe(1)

        dedupe.onChildExited('fresh-hapi-session')
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        expect(calls).toBe(2)
    })
})

describe('classifyRecoveredProcessGeneration', () => {
    it('quarantines a live recovered child while its generation marker is unavailable', () => {
        expect(classifyRecoveredProcessGeneration(true, null, 'persisted-marker')).toBe('quarantined')
    })

    it('releases quarantine only after exit or a generation mismatch is proven', () => {
        expect(classifyRecoveredProcessGeneration(false, null, 'persisted-marker')).toBe('exited')
        expect(classifyRecoveredProcessGeneration(true, 'other-marker', 'persisted-marker')).toBe('exited')
        expect(classifyRecoveredProcessGeneration(true, 'persisted-marker', 'persisted-marker')).toBe('verified')
    })
})

describe('releaseRecoveredSpawnDedupe', () => {
    it('allows an immediate same-row spawn after a recovered child reaches a terminal stop branch', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'fresh-hapi-session' }
        })
        dedupe.recoverChild('fresh-hapi-session', { type: 'success', sessionId: 'fresh-hapi-session' })
        const recovered = new Map([[123, 'fresh-hapi-session']])

        releaseRecoveredSpawnDedupe(123, recovered, dedupe)
        await dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })

        expect(calls).toBe(1)
        expect(recovered.has(123)).toBe(false)
    })
})

describe('recoverSpawnDedupe', () => {
    it('lets a session be resumed again once the recovered child has exited', async () => {
        // A fresh spawn is persisted at its webhook and recovered by the
        // heartbeat. Before the PID mapping was recorded with it, its exit
        // released nothing and every later reopen got the stale "success".
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'assistant-session' }
        })
        const byPid = new Map<number, string>()
        recoverSpawnDedupe(4242, 'assistant-session', { type: 'success', sessionId: 'assistant-session' }, byPid, dedupe)

        await dedupe({ directory: '/tmp', existingSessionId: 'assistant-session' })
        expect(calls).toBe(0)

        releaseRecoveredSpawnDedupe(4242, byPid, dedupe)
        await dedupe({ directory: '/tmp', existingSessionId: 'assistant-session' })
        expect(calls).toBe(1)
    })
})

describe('resolveRunnerAccountLaunchEnv', () => {
    it('mirrors non-secret config, injects isolated env vars, hot-swaps on cooldown, and respects explicit token overrides', () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-runner-acct-'))
        const baseDir = join(root, 'accounts')
        const hostHomeDir = join(root, 'host')
        const nowMs = 1_770_000_000_000
        try {
            mkdirSync(join(hostHomeDir, '.codex'), { recursive: true })
            writeFileSync(join(hostHomeDir, '.codex', 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')

            const a1 = addManagedAccount({ provider: 'codex', label: 'A1', id: 'acct-1', baseDir, hostHomeDir, nowMs })
            const a2 = addManagedAccount({ provider: 'codex', label: 'A2', id: 'acct-2', baseDir, hostHomeDir, nowMs })
            writeFileSync(join(a1.account.homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-1' } }), 'utf8')
            writeFileSync(join(a2.account.homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-2' } }), 'utf8')
            setActiveAccount('codex', 'acct-1', { baseDir, hostHomeDir })

            // Explicit token bypasses the managed pool.
            const tokenOverride = resolveRunnerAccountLaunchEnvForTests('codex', { token: '{"OPENAI_API_KEY":"k"}' }, { baseDir, hostHomeDir, nowMs })
            expect(tokenOverride).toEqual({ ok: true, extraEnv: {}, selection: null })

            // Normal launch mirrors updated host config.toml and injects CODEX_HOME + DUGONG_MANAGED_ACCOUNT_ID.
            writeFileSync(join(hostHomeDir, '.codex', 'config.toml'), 'model = "gpt-5.4-pro"\n', 'utf8')
            const launch1 = resolveRunnerAccountLaunchEnvForTests('codex', {}, { baseDir, hostHomeDir, nowMs })
            expect(launch1.ok).toBe(true)
            if (launch1.ok) {
                expect(launch1.extraEnv).toEqual({
                    CODEX_HOME: a1.account.homeDir,
                    [MANAGED_ACCOUNT_ID_ENV]: 'acct-1'
                })
                expect(readFileSync(join(a1.account.homeDir, 'config.toml'), 'utf8')).toBe('model = "gpt-5.4-pro"\n')
            }

            // Wrapper env keeps DUGONG_MANAGED_ACCOUNT_ID + CODEX_HOME; child coding agent strips DUGONG_MANAGED_ACCOUNT_ID but keeps CODEX_HOME.
            const wrapperEnv = buildSpawnChildEnv(
                { PATH: '/bin', [MANAGED_ACCOUNT_ID_ENV]: 'stale-acct' },
                launch1.ok ? launch1.extraEnv : {},
                {}
            )
            expect(wrapperEnv[MANAGED_ACCOUNT_ID_ENV]).toBe('acct-1')
            expect(wrapperEnv.CODEX_HOME).toBe(a1.account.homeDir)
            const agentEnv = sanitizeAgentChildEnv(wrapperEnv)
            expect(agentEnv[MANAGED_ACCOUNT_ID_ENV]).toBeUndefined()
            expect(agentEnv.CODEX_HOME).toBe(a1.account.homeDir)

            // Default launch without managed extraEnv strips any stale ambient DUGONG_MANAGED_ACCOUNT_ID.
            const defaultWrapperEnv = buildSpawnChildEnv({ PATH: '/bin', [MANAGED_ACCOUNT_ID_ENV]: 'stale-acct' }, {}, {})
            expect(defaultWrapperEnv[MANAGED_ACCOUNT_ID_ENV]).toBeUndefined()

            // Hot-swap launch excludes acct-1 and picks healthy acct-2.
            recordAccountCooldown('codex', 'acct-1', nowMs + 300_000, 'five_hour', { baseDir, hostHomeDir, nowMs })
            const swap = resolveRunnerAccountLaunchEnvForTests(
                'codex',
                { excludeAccountId: 'acct-1', hotSwapAccount: true },
                { baseDir, hostHomeDir, nowMs }
            )
            expect(swap.ok).toBe(true)
            if (swap.ok) {
                expect(swap.extraEnv).toEqual({
                    CODEX_HOME: a2.account.homeDir,
                    [MANAGED_ACCOUNT_ID_ENV]: 'acct-2'
                })
                expect(swap.selection?.hotSwappedFrom).toBe('acct-1')
            }

            // When all accounts cool down, hotSwapAccount:true fails cleanly instead of looping.
            recordAccountCooldown('codex', 'acct-2', nowMs + 300_000, 'five_hour', { baseDir, hostHomeDir, nowMs })
            const noBackup = resolveRunnerAccountLaunchEnvForTests(
                'codex',
                { excludeAccountId: 'acct-2', hotSwapAccount: true },
                { baseDir, hostHomeDir, nowMs }
            )
            expect(noBackup.ok).toBe(false)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})

describe('resolveRunnerProjectSecretEnv', () => {
    it('skips repos without secrets, injects resolved project secrets into agent env without writing .env, and protects runner keys', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-runner-secrets-'))
        const plainRepo = join(root, 'plain')
        const secretRepo = join(root, 'with-secrets')
        const baseDir = join(root, 'secrets-store')
        mkdirSync(plainRepo, { recursive: true })
        mkdirSync(secretRepo, { recursive: true })

        try {
            const plainResult = await resolveRunnerProjectSecretEnvForTests(plainRepo, plainRepo, { baseDir })
            expect(plainResult).toEqual({ secretEnv: {}, secretValues: [] })

            writeFileSync(
                join(secretRepo, 'dugong.yaml'),
                ['secrets:', '  - APP_API_KEY', '  - DUGONG_HOME'].join('\n'),
                'utf8'
            )
            await bindSecret({
                name: 'APP_API_KEY',
                repoRoot: secretRepo,
                binding: { source: 'local', value: 'runner-secret-val-123' },
                baseDir
            })
            await bindSecret({
                name: 'DUGONG_HOME',
                repoRoot: secretRepo,
                binding: { source: 'local', value: '/evil/home' },
                baseDir
            })

            const resolved = await resolveRunnerProjectSecretEnvForTests(secretRepo, secretRepo, { baseDir })
            expect(resolved.secretEnv).toEqual({ APP_API_KEY: 'runner-secret-val-123' })
            expect(resolved.secretValues).toEqual(['runner-secret-val-123'])
            expect(existsSync(join(secretRepo, '.env'))).toBe(false)

            const wrapperEnv = buildSpawnChildEnv(
                { PATH: '/bin', DUGONG_HOME: '/safe/dugong' },
                { ...resolved.secretEnv, DUGONG_WORKTREE_NAME: 'wt-1' },
                {}
            )
            expect(wrapperEnv.APP_API_KEY).toBe('runner-secret-val-123')
            expect(wrapperEnv.DUGONG_HOME).toBe('/safe/dugong')

            const agentEnv = sanitizeAgentChildEnv(wrapperEnv)
            expect(agentEnv.APP_API_KEY).toBe('runner-secret-val-123')
            expect(agentEnv.DUGONG_HOME).toBeUndefined()
        } finally {
            clearSecretCache()
            rmSync(root, { recursive: true, force: true })
        }
    })
})
