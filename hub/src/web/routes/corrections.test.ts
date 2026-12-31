import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
    CREATABLE_AGENT_FLAVORS,
    HUB_DOMAIN_EVENT,
    type ApplyCorrectionResponse,
    type AutoMemoryCorrectionResponse,
    type SuggestCorrectionResponse,
    type TaskListResponse
} from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { SkillRepoService } from '../../skills/skillRepoService'
import { Store } from '../../store'
import { HubEventRouter } from '../../sync/hubEventRouter'
import type { SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { TaskOrchestrator } from '../../sync/taskOrchestrator'
import { buildTaskMemoryIndex } from '../../tasks/taskMemories'
import type { WebAppEnv } from '../middleware/auth'
import { createAssistantRoutes } from './assistant'
import { createCorrectionRoutes } from './corrections'
import { createTasksRoutes } from './tasks'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

function buildHarness(options?: {
    complete?: Parameters<typeof createCorrectionRoutes>[0]['complete']
    pilotPaths?: string[]
    skillRepoService?: SkillRepoService
    store?: Store
    startTask?: (taskId: string, namespace: string) => Promise<{ outcome: 'started'; runId: string; sessionId: string } | { outcome: 'spawn-failed'; message: string }>
}) {
    const store = options?.store ?? new Store(':memory:')
    const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: options?.pilotPaths ?? ['/home/kzz'] })
    const regularUser = store.workspaceUsers.create({ namespace: 'default', name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, ['kzz'])
    const published: SyncEvent[] = []

    const session = store.sessions.getOrCreateSession(
        'tag-pilot-1',
        {
            path: '/home/kzz/worktrees/wt-1',
            worktree: { basePath: '/home/kzz/dugong', branch: 'feat/x', name: 'wt-1', worktreePath: '/home/kzz/worktrees/wt-1' },
            machineId: 'box-1',
            flavor: 'codex'
        },
        {},
        'default'
    )
    store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'Used rgba(0,0,0,0.1).' } })
    const msg = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '别在组件里写 rgba，只从 DESIGN.md 取色。' } })

    const task = store.tasks.create({
        namespace: 'default',
        title: 'Build banner',
        prompt: 'Build banner',
        workdir: '/home/kzz/dugong',
        machineId: 'box-1',
        spawn: { flavor: 'claude', model: 'opus', sandbox: 'bugfix' }
    })
    store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId: session.id, column: 'review' })

    const orchestrator = options?.startTask
        ? ({ startTask: options.startTask } as unknown as TaskOrchestrator)
        : null

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createCorrectionRoutes({
        store,
        pilot,
        getSyncEngine: () => null,
        getTaskOrchestrator: () => orchestrator,
        skillRepoService: options?.skillRepoService ?? null,
        publish: (event) => published.push(event),
        complete: options?.complete ?? null
    }))
    app.route('/api', createTasksRoutes({
        store,
        getSyncEngine: () => null,
        getTaskOrchestrator: () => orchestrator,
        getTaskReview: () => null,
        getTaskWorktree: () => null
    }))

    return { app, store, pilotUser, regularUser, session, task, msg, published }
}

describe('correction routes', () => {
    it('allows regular members on their own sessions while blocking cross-user access', async () => {
        const { store, pilotUser, regularUser, session } = buildHarness()
        const regularSession = store.sessions.getOrCreateSession(
            'tag-regular-1',
            { path: '/home/other/demo-app', machineId: 'box-1', flavor: 'codex' },
            {},
            'default'
        )
        const regularTask = store.tasks.create({
            namespace: 'default',
            title: 'Regular task',
            prompt: 'Regular task',
            workdir: '/home/other/demo-app',
            machineId: 'box-1',
            spawn: { flavor: 'codex' }
        })
        store.tasks.startRun({
            taskId: regularTask.id,
            namespace: 'default',
            origin: 'user',
            sessionId: regularSession.id,
            column: 'review'
        })

        const memberApp = new Hono<WebAppEnv>()
        memberApp.use('*', async (c, next) => {
            c.set('namespace', 'default')
            c.set('authUser', {
                id: regularUser.id,
                username: 'other',
                name: 'other',
                role: 'member',
                pilot: false,
                namespace: 'default',
                workspaceUserId: regularUser.id,
                mustChangePassword: false
            })
            await next()
        })
        memberApp.route('/api', createCorrectionRoutes({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            getSyncEngine: () => null,
            publish: () => {},
            complete: null
        }))

        // Regular member succeeds on own session/task
        const ownSuggest = await memberApp.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: regularUser.id,
                sessionId: regularSession.id,
                messageText: '别写死颜色'
            })
        })
        expect(ownSuggest.status).toBe(200)

        const ownApply = await memberApp.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: regularUser.id,
                sessionId: regularSession.id,
                target: 'memory',
                title: 'Reply concise',
                description: 'Keep replies concise',
                content: 'Reply concisely.'
            })
        })
        expect(ownApply.status).toBe(201)

        // Cross-user workspaceUserId is rejected with 403
        const crossUserRes = await memberApp.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: regularSession.id,
                messageText: '别写死颜色'
            })
        })
        expect(crossUserRes.status).toBe(403)

        // Cross-user sessionId (another user's task/workdir) is rejected with 403
        const crossSessionRes = await memberApp.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: regularUser.id,
                sessionId: session.id,
                messageText: '别写死颜色'
            })
        })
        expect(crossSessionRes.status).toBe(403)
    })

    it('returns model suggestion when available and falls back cleanly otherwise', async () => {
        let seenPrompt = ''
        const { app, pilotUser, session, msg } = buildHarness({
            complete: async ({ prompt }) => {
                seenPrompt = prompt
                return JSON.stringify({
                    target: 'lint',
                    reason: 'Color literal can be checked statically.',
                    title: '禁止组件内写 rgba',
                    description: '组件颜色统一取自 DESIGN.md 变量',
                    content: '在 rules/ast-grep/ 新增规则禁止 web 组件写 rgba 颜色。'
                })
            }
        })

        const res = await app.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                messageText: '别在组件里写 rgba，只从 DESIGN.md 取色。',
                messageSeq: msg.seq
            })
        })
        expect(res.status).toBe(200)
        const body = await res.json() as SuggestCorrectionResponse
        expect(body.workdir).toBe('/home/kzz/dugong')
        expect(body.suggestion.source).toBe('model')
        expect(body.suggestion.target).toBe('lint')
        expect(body.suggestion.title).toBe('禁止组件内写 rgba')
        expect(seenPrompt).toContain('Used rgba(0,0,0,0.1).')

        const fallbackHarness = buildHarness({ complete: null })
        const fallbackRes = await fallbackHarness.app.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: fallbackHarness.pilotUser.id,
                sessionId: fallbackHarness.session.id,
                messageText: '回复先给结论再讲理由'
            })
        })
        expect(fallbackRes.status).toBe(200)
        const fallbackBody = await fallbackRes.json() as SuggestCorrectionResponse
        expect(fallbackBody.suggestion.source).toBe('fallback')
        expect(fallbackBody.suggestion.target).toBe('memory')
    })

    it('writes feedback memories directly into assistant_memories with deduplicated names and SSE broadcast', async () => {
        const { app, store, pilotUser, session, msg, published } = buildHarness()

        const first = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                target: 'memory',
                title: '先给结论再讲理由',
                description: '简体中文沟通先给结论',
                content: '所有回复一律先给结论再展开理由。',
                messageSeq: msg.seq
            })
        })
        expect(first.status).toBe(201)
        const firstBody = await first.json() as Extract<ApplyCorrectionResponse, { target: 'memory' }>
        expect(firstBody.target).toBe('memory')
        expect(firstBody.memory.type).toBe('feedback')
        expect(firstBody.memory.scope).toBe('repo')
        expect(firstBody.memory.scopeRef).toBe('/home/kzz/dugong')
        expect(firstBody.memory.source).toEqual({ sessionId: session.id, messageSeq: msg.seq })
        expect(published.some((event) => event.type === 'assistant-memory-updated' && event.memoryId === firstBody.memory.id)).toBe(true)

        // Second identical title gets deduplicated instead of failing with 409.
        const second = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                target: 'memory',
                title: '先给结论再讲理由',
                description: '重复提交不冲突',
                content: '补充说明。'
            })
        })
        expect(second.status).toBe(201)
        const secondBody = await second.json() as Extract<ApplyCorrectionResponse, { target: 'memory' }>
        expect(secondBody.memory.name).toBe('先给结论再讲理由 (2)')
        expect(store.assistant.listMemories('default', pilotUser.id)).toHaveLength(2)
        const ledger = store.taskCorrections.listForUser('default', pilotUser.id)
        expect(ledger).toHaveLength(2)
        expect(ledger[0]?.target).toBe('memory')
        expect(ledger[0]?.targetLabel).toBeNull()
        expect(ledger[0]?.createdMemoryId).toBe(secondBody.memory.id)
    })

    it('creates a background PR task hidden from GET /api/tasks and auto-starts it when orchestrator is available', async () => {
        const startedTasks: string[] = []
        const { app, store, pilotUser, session, task: regularTask, published } = buildHarness({
            startTask: async (taskId, namespace) => {
                startedTasks.push(taskId)
                store.tasks.move(taskId, namespace, 'running')
                return { outcome: 'started', runId: 'run-bg-1', sessionId: 'sess-bg-1' }
            }
        })

        const res = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                target: 'lint',
                title: '禁止组件内写 rgba',
                description: '新增 ast-grep 规则检查 rgba',
                content: '在 rules/ast-grep/ 下增加禁止组件写死 rgba 颜色的规则与单测。',
                originalMessage: '别在组件里写 rgba，只从 DESIGN.md 取色。'
            })
        })
        expect(res.status).toBe(201)
        const body = await res.json() as Exclude<ApplyCorrectionResponse, { target: 'memory' }>
        expect(body.target).toBe('lint')
        expect(body.started).toBe(true)
        expect(startedTasks).toEqual([body.task.id])
        expect(body.task.column).toBe('running')
        expect(body.task.workdir).toBe('/home/kzz/dugong')
        expect(body.task.machineId).toBe('box-1')
        expect(body.task.isolation).toBe('worktree')
        expect(body.task.spawn).toEqual({ flavor: 'claude', model: 'opus', permissionMode: 'auto' })
        expect(body.task.prompt).toContain('rules/ast-grep/')
        expect(body.task.prompt).toContain('pull request')
        expect(body.task.prompt).toContain(`/sessions/${session.id}`)
        expect(published.some((event) => event.type === 'task-updated' && event.taskId === body.task.id)).toBe(true)
        const ledger = store.taskCorrections.listForUser('default', pilotUser.id)
        expect(ledger).toHaveLength(1)
        expect(ledger[0]?.target).toBe('lint')
        expect(ledger[0]?.targetLabel).toBe('rules/ast-grep')
        expect(ledger[0]?.createdTaskId).toBe(body.task.id)

        // Hidden from normal sidebar GET /api/tasks and column counts, but directly readable by id.
        const listRes = await app.request(`/api/tasks?workspaceUser=${pilotUser.id}`)
        expect(listRes.status).toBe(200)
        const listBody = await listRes.json() as TaskListResponse
        expect(listBody.tasks.map((item) => item.id)).toEqual([regularTask.id])
        expect(listBody.counts.running ?? 0).toBe(0)

        const detailRes = await app.request(`/api/tasks/${body.task.id}`)
        expect(detailRes.status).toBe(200)
    })

    it('surfaces editable personal skills and creates a PR refinement card in the local skill repo checkout', async () => {
        const root = mkdtempSync(join(tmpdir(), 'dugong-corr-skill-'))
        tempDirs.push(root)
        const dataDir = join(root, 'data')
        const workspaceRoot = join(root, 'ws')
        const deckDir = join(workspaceRoot, 'deck-toolkit')
        mkdirSync(join(deckDir, 'skills', 'slide-review'), { recursive: true })
        writeFileSync(
            join(deckDir, 'skills', 'slide-review', 'SKILL.md'),
            '---\nname: slide-review\ndescription: Review presentation slides\n---\nCheck density.\n',
            'utf-8'
        )
        const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
        git(deckDir, ['init', '-b', 'main'])
        git(deckDir, ['config', 'user.email', 'test@example.local'])
        git(deckDir, ['config', 'user.name', 'Test'])
        git(deckDir, ['add', '.'])
        git(deckDir, ['commit', '-m', 'init'])
        git(deckDir, ['remote', 'add', 'origin', 'https://github.com/ykz9527/deck-toolkit'])

        const store = new Store(':memory:')
        const skillRepoService = new SkillRepoService(store, dataDir, { syncIntervalMs: 0 })
        const { app, pilotUser, regularUser, session } = buildHarness({
            store,
            skillRepoService,
            pilotPaths: [workspaceRoot]
        })

        // Register kzz's personal repo + another user's private repo (must stay isolated).
        const deckRepo = store.skillRepos.create({
            namespace: 'default',
            scope: 'user',
            workspaceUserId: pilotUser.id,
            name: 'deck-toolkit',
            repoUrl: deckDir,
            branch: 'main'
        })
        await skillRepoService.syncRepo(deckRepo)

        const otherRepo = store.skillRepos.create({
            namespace: 'default',
            scope: 'user',
            workspaceUserId: regularUser.id,
            name: 'other-private',
            repoUrl: deckDir,
            branch: 'main'
        })
        await skillRepoService.syncRepo(otherRepo)

        // 1. Suggest surfaces only kzz's editable skill repo + skill and matches slide-review.
        const suggestRes = await app.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                messageText: '以后用 $slide-review 审 PPT 时每页最多 3 个要点'
            })
        })
        expect(suggestRes.status).toBe(200)
        const suggestBody = await suggestRes.json() as SuggestCorrectionResponse
        expect(suggestBody.skillRepos?.map((r) => r.name)).toEqual(['deck-toolkit'])
        expect(suggestBody.skills?.map((s) => `${s.repoName}/${s.name}`)).toEqual(['deck-toolkit/slide-review'])
        expect(suggestBody.suggestion.target).toBe('skill')
        expect(suggestBody.suggestion.skillAction).toBe('refine')
        expect(suggestBody.suggestion.skillName).toBe('slide-review')
        expect(suggestBody.suggestion.skillRepoId).toBe(deckRepo.id)

        // 2. Apply opens a worktree card directly in deck-toolkit pointing at skills/slide-review/SKILL.md.
        const applyRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                target: 'skill',
                title: 'Limit bullets in slide-review',
                description: 'Cap bullets at 3 per slide.',
                content: 'Add a rule to slide-review enforcing <= 3 bullets per slide.',
                skillRepoId: deckRepo.id,
                skillName: 'slide-review'
            })
        })
        expect(applyRes.status).toBe(201)
        const applyBody = await applyRes.json() as Exclude<ApplyCorrectionResponse, { target: 'memory' }>
        expect(applyBody.target).toBe('skill')
        expect(applyBody.task.workdir).toBe(deckDir)
        expect(applyBody.task.baseRef).toBe('main')
        expect(applyBody.task.isolation).toBe('worktree')
        expect(applyBody.task.prompt).toContain('skills/slide-review/SKILL.md')
        expect(applyBody.task.prompt).toContain('pull request')
        const skillLedger = store.taskCorrections.listForUser('default', pilotUser.id)
        expect(skillLedger).toHaveLength(1)
        expect(skillLedger[0]?.target).toBe('skill')
        expect(skillLedger[0]?.targetLabel).toBe('skills/slide-review/SKILL.md')
        expect(skillLedger[0]?.createdTaskId).toBe(applyBody.task.id)

        // 3. Cross-user isolation: pilotUser cannot target another user's personal skill repo.
        const forbiddenRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                sessionId: session.id,
                target: 'skill',
                title: 'Cross-user attempt',
                description: 'Should fail',
                content: 'Should not access otherRepo',
                skillRepoId: otherRepo.id
            })
        })
        expect(forbiddenRes.status).toBe(404)
        store.close()
    })

    it('silently saves deduplicated high-confidence chat corrections with anti-spam cap, undo cleanup, authz checks, and event clustering', async () => {
        const store = new Store(':memory:')
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/workspace/demo-app'] })
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'bob', paths: ['/home/user/other-app'] })
        const pilot = createPilot(store.workspaceUsers)
        const published: SyncEvent[] = []
        const now = 1_750_000_000_000
        const router = new HubEventRouter({ store, getOwnerUserId: () => '1', now: () => now })

        const aliceSession = store.sessions.getOrCreateSession(
            'tag-auto-alice',
            { path: '/workspace/demo-app', machineId: 'box-1', flavor: CREATABLE_AGENT_FLAVORS[0] },
            {},
            'default'
        )
        const aliceTask = store.tasks.create({
            namespace: 'default',
            title: 'Style header',
            prompt: 'Style header',
            workdir: '/workspace/demo-app',
            machineId: 'box-1',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
        })
        store.tasks.startRun({
            taskId: aliceTask.id,
            namespace: 'default',
            origin: 'user',
            sessionId: aliceSession.id,
            column: 'running'
        })

        const bobSession = store.sessions.getOrCreateSession(
            'tag-auto-bob',
            { path: '/home/user/other-app', machineId: 'box-1', flavor: CREATABLE_AGENT_FLAVORS[0] },
            {},
            'default'
        )

        const memberApp = new Hono<WebAppEnv>()
        memberApp.use('*', async (c, next) => {
            c.set('namespace', 'default')
            c.set('authUser', {
                id: alice.id,
                username: 'alice',
                name: 'alice',
                role: 'member',
                pilot: false,
                namespace: 'default',
                workspaceUserId: alice.id,
                mustChangePassword: false
            })
            await next()
        })
        memberApp.route('/api', createCorrectionRoutes({
            store,
            pilot,
            getSyncEngine: () => null,
            publish: (event) => published.push(event),
            onCorrectionRecorded: (notice) => router.onCorrectionRecorded(notice),
            complete: null
        }))
        memberApp.route('/api', createAssistantRoutes({
            store,
            publish: (event) => published.push(event),
            getAssistantService: () => null
        }))

        // 1. Plain question / casual reply does NOT trigger silent save.
        const questionRes = await memberApp.request('/api/corrections/auto-memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                sessionId: aliceSession.id,
                messageText: '以后一律用 bun 跑单测吗？'
            })
        })
        expect(questionRes.status).toBe(200)
        expect(await questionRes.json()).toEqual({
            saved: false,
            deduped: false,
            memory: null,
            skippedReason: 'low_confidence'
        })

        // 2. High-confidence directive silently persists repo feedback memory + immediately injects into taskMemories.
        const firstRes = await memberApp.request('/api/corrections/auto-memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                sessionId: aliceSession.id,
                messageText: '以后一律使用 DESIGN.md 里的单色变量，不要写死 hex 颜色',
                messageSeq: 4
            })
        })
        expect(firstRes.status).toBe(201)
        const firstBody = await firstRes.json() as AutoMemoryCorrectionResponse
        expect(firstBody.saved).toBe(true)
        expect(firstBody.deduped).toBe(false)
        expect(firstBody.memory?.scope).toBe('repo')
        expect(firstBody.memory?.scopeRef).toBe('/workspace/demo-app')
        expect(firstBody.memory?.type).toBe('feedback')
        expect(published.some((e) => e.type === 'assistant-memory-updated' && e.memoryId === firstBody.memory?.id)).toBe(true)

        const memoryIndex = buildTaskMemoryIndex(store, pilot, aliceTask)
        expect(memoryIndex).toContain('以后一律使用 DESIGN.md 里的单色变量')

        // 3. Re-submitting same directive (even with punctuation differences) deduplicates idempotently.
        const dupRes = await memberApp.request('/api/corrections/auto-memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                sessionId: aliceSession.id,
                messageText: '以后一律使用DESIGN.md里的单色变量不要写死hex颜色！'
            })
        })
        expect(dupRes.status).toBe(200)
        const dupBody = await dupRes.json() as AutoMemoryCorrectionResponse
        expect(dupBody.saved).toBe(false)
        expect(dupBody.deduped).toBe(true)
        expect(dupBody.memory?.id).toBe(firstBody.memory?.id)
        expect(store.assistant.listMemories('default', alice.id)).toHaveLength(1)

        // 4. Cross-user session access is strictly rejected with 403.
        const crossSession = await memberApp.request('/api/corrections/auto-memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: alice.id,
                sessionId: bobSession.id,
                messageText: 'Always use strict TypeScript types.'
            })
        })
        expect(crossSession.status).toBe(403)

        // 5. Undo removes both assistant_memories and task_corrections ledger row.
        const undoRes = await memberApp.request(`/api/assistant/memories/${firstBody.memory!.id}`, {
            method: 'DELETE'
        })
        expect(undoRes.status).toBe(200)
        expect(store.assistant.listMemories('default', alice.id)).toHaveLength(0)
        expect(store.taskCorrections.listForUser('default', alice.id)).toHaveLength(0)

        // 6. Per-session cap limits auto-saved memories to 3 distinct items per session and clusters cross-task events.
        const directives = [
            '记住不要在脚本里使用 pkill 命令',
            '以后统一用 bun run test 跑单测',
            'Never use raw hex colors in web components.',
            'Always run typecheck before opening a pull request.'
        ]
        const outcomes: AutoMemoryCorrectionResponse[] = []
        for (const text of directives) {
            const res = await memberApp.request('/api/corrections/auto-memory', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    workspaceUserId: alice.id,
                    sessionId: aliceSession.id,
                    messageText: text
                })
            })
            outcomes.push(await res.json() as AutoMemoryCorrectionResponse)
        }
        expect(outcomes.slice(0, 3).every((o) => o.saved)).toBe(true)
        expect(outcomes[3]).toEqual({
            saved: false,
            deduped: false,
            memory: null,
            skippedReason: 'session_cap'
        })

        // Event digest clusters repeated repo corrections with repo:<workdir> tag and recentRepoCount.
        const digest = router.getUserEventDigest('default', alice.id, { now })
        expect(digest.countsByType[HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED]).toBeGreaterThanOrEqual(3)
        expect(digest.correctionClusters).toHaveLength(1)
        expect(digest.correctionClusters[0]?.repo).toBe('/workspace/demo-app')
        expect(digest.correctionClusters[0]?.correctionCount).toBeGreaterThanOrEqual(3)
        const latestEvent = digest.recentEvents.find((e) => e.eventType === HUB_DOMAIN_EVENT.TASK_CORRECTION_DETECTED)
        expect(latestEvent?.tags).toContain('repo:/workspace/demo-app')
        expect((latestEvent?.payload as { recentRepoCount?: number } | null)?.recentRepoCount).toBeGreaterThanOrEqual(2)

        router.stop()
        store.close()
    })

    it('honors start: true vs start: false on POST /api/corrections/apply and safely degrades to backlog when no machine is online', async () => {
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/workspace/demo-app'] })
        const pilot = createPilot(store.workspaceUsers)
        const session = store.sessions.getOrCreateSession(
            'tag-start-1',
            { path: '/workspace/demo-app', machineId: 'box-1', flavor: CREATABLE_AGENT_FLAVORS[0] },
            {},
            'default'
        )
        const task = store.tasks.create({
            namespace: 'default',
            title: 'Demo feature',
            prompt: 'Demo feature',
            workdir: '/workspace/demo-app',
            machineId: 'box-1',
            spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] }
        })
        store.tasks.startRun({
            taskId: task.id,
            namespace: 'default',
            origin: 'user',
            sessionId: session.id,
            column: 'review'
        })

        let machineOnline = true
        const fakeEngine = {
            getMachine: (id: string) => (id === 'box-1' ? { id: 'box-1', active: machineOnline } : undefined),
            getMachinesByNamespace: () => (machineOnline ? [{ id: 'box-1', active: true }] : [{ id: 'box-1', active: false }]),
            getOnlineMachinesByNamespace: () => (machineOnline ? [{ id: 'box-1', active: true }] : [])
        } as unknown as SyncEngine

        const startedIds: string[] = []
        const orchestrator = {
            startTask: async (taskId: string, namespace: string) => {
                startedIds.push(taskId)
                store.tasks.move(taskId, namespace, 'running')
                return { outcome: 'started' as const, runId: 'run-1', sessionId: 'sess-run-1' }
            }
        } as unknown as TaskOrchestrator

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCorrectionRoutes({
            store,
            pilot,
            getSyncEngine: () => fakeEngine,
            getTaskOrchestrator: () => orchestrator,
            publish: () => {},
            complete: null
        }))

        // 1. start: true with online machine immediately launches learning card.
        const startTrueRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: user.id,
                sessionId: session.id,
                target: 'rule',
                title: 'Use placeholder paths in tests',
                description: 'Never put personal paths in public repo tests.',
                content: 'Document placeholder test paths in AGENTS.md.',
                start: true
            })
        })
        expect(startTrueRes.status).toBe(201)
        const startTrueBody = await startTrueRes.json() as Exclude<ApplyCorrectionResponse, { target: 'memory' }>
        expect(startTrueBody.started).toBe(true)
        expect(startTrueBody.task.column).toBe('running')
        expect(startedIds).toEqual([startTrueBody.task.id])

        // 2. start: false leaves card cleanly in backlog without calling startTask or setting startError.
        const startFalseRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: user.id,
                sessionId: session.id,
                target: 'lint',
                title: 'Block raw hex literals',
                description: 'Add ast-grep rule for hex literals.',
                content: 'Add ast-grep rule banning raw hex colors.',
                start: false
            })
        })
        expect(startFalseRes.status).toBe(201)
        const startFalseBody = await startFalseRes.json() as Exclude<ApplyCorrectionResponse, { target: 'memory' }>
        expect(startFalseBody.started).toBe(false)
        expect(startFalseBody.startError).toBeUndefined()
        expect(startFalseBody.task.column).toBe('backlog')
        expect(startedIds).toHaveLength(1)

        // 3. start: true when NO machine is online safely degrades to backlog with startError.
        machineOnline = false
        const offlineRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: user.id,
                sessionId: session.id,
                target: 'skill',
                title: 'Add deploy verification checklist',
                description: 'Verify web bundle before shipping.',
                content: 'Add a skill checklist for pre-deploy checks.',
                start: true
            })
        })
        expect(offlineRes.status).toBe(201)
        const offlineBody = await offlineRes.json() as Exclude<ApplyCorrectionResponse, { target: 'memory' }>
        expect(offlineBody.started).toBe(false)
        expect(offlineBody.startError).toBe('No runner online')
        expect(offlineBody.task.column).toBe('backlog')
        expect(startedIds).toHaveLength(1)

        store.close()
    })
})
