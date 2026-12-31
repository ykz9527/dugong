import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { ApplyCorrectionResponse, SuggestCorrectionResponse, TaskListResponse } from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { SkillRepoService } from '../../skills/skillRepoService'
import { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import type { TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { WebAppEnv } from '../middleware/auth'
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
})
