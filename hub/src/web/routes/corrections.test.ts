import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { ApplyCorrectionResponse, SuggestCorrectionResponse } from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import type { SyncEvent } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createCorrectionRoutes } from './corrections'

function buildHarness(options?: {
    complete?: Parameters<typeof createCorrectionRoutes>[0]['complete']
}) {
    const store = new Store(':memory:')
    const pilotUser = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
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

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createCorrectionRoutes({
        store,
        pilot,
        getSyncEngine: () => null,
        publish: (event) => published.push(event),
        complete: options?.complete ?? null
    }))

    return { app, store, pilotUser, regularUser, session, task, msg, published }
}

describe('correction routes', () => {
    it('rejects non-pilot workspace users on both suggest and apply', async () => {
        const { app, regularUser, session } = buildHarness()

        const suggestRes = await app.request('/api/corrections/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: regularUser.id,
                sessionId: session.id,
                messageText: '别写死颜色'
            })
        })
        expect(suggestRes.status).toBe(403)

        const applyRes = await app.request('/api/corrections/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: regularUser.id,
                sessionId: session.id,
                target: 'memory',
                title: 'Reply concise',
                description: 'Keep replies concise',
                content: 'Reply concisely.'
            })
        })
        expect(applyRes.status).toBe(403)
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
    })

    it('creates a backlog worktree task card for lint/rule/skill corrections and strips sandbox/adopted flags', async () => {
        const { app, store, pilotUser, session, published } = buildHarness()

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
        expect(body.task.column).toBe('backlog')
        expect(body.task.workdir).toBe('/home/kzz/dugong')
        expect(body.task.machineId).toBe('box-1')
        expect(body.task.isolation).toBe('worktree')
        expect(body.task.spawn).toEqual({ flavor: 'claude', model: 'opus' })
        expect(body.task.prompt).toContain('rules/ast-grep/')
        expect(body.task.prompt).toContain(`/sessions/${session.id}`)
        expect(store.tasks.get(body.task.id)?.column).toBe('backlog')
        expect(published.some((event) => event.type === 'task-updated' && event.taskId === body.task.id)).toBe(true)
    })
})
