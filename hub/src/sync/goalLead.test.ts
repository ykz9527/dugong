import { afterEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    GOAL_EVENT_MARKER,
    GOAL_LEAD_FLAVORS,
    TASK_GOAL_DAILY_WAKES,
    TASK_GOAL_ELASTIC_MAX_RUNNING,
    TASK_GOAL_MAX_RUNNING,
    encodeTaskError,
    formatTaskErrorText,
    parseGoalLeadMessage,
    type TaskPullRequest
} from '@hapi/protocol'
import { Store, type StoredTask } from '../store'
import { goalWakeDay } from '../store/taskGoalStore'
import { GoalLead, cardWorkingDir, computeGoalMaxRunningCards, detectMachineGitRepo, formatNonReadyDeployRunMessage, isTerminalDeployRunStatus, leadMayAnswer, resolveGoalCardPermissionMode, resolveGoalLeadPermissionMode, shouldCloseDeployAsk, type GoalAttentionNotice, type GoalLeadDeps, type GoalLeadSession } from './goalLead'

const dirs: string[] = []
const db = (store: Store) => (store as unknown as { db: Database }).db
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(overrides: Partial<GoalLeadDeps> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'goal-lead-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'hub.db'))
    const user = store.workspaceUsers.create({ namespace: 'default', name: 'Owner', paths: ['/repo'] })
    const sessions = new Map<string, GoalLeadSession>()
    const sent: Array<{ sessionId: string; text: string }> = []
    const started: Array<{ taskId: string; prompt?: string }> = []
    const merged: string[] = []
    const notes: string[] = []
    let sessionCounter = 0
    const startTask: GoalLeadDeps['startTask'] = async (taskId, namespace, prompt) => {
        started.push({ taskId, prompt })
        const run = store.tasks.startRun({ taskId, namespace, origin: 'user' })
        if (run.outcome !== 'started') return { outcome: 'already-running', task: store.tasks.get(taskId)! }
        const tag = `s${++sessionCounter}`
        const sessionId = store.sessions.getOrCreateSession(tag, { path: '/repo' }, {}, 'default').id
        store.tasks.attachRunSession(run.run.id, sessionId)
        sessions.set(sessionId, { active: true, thinking: true, requests: {} })
        return { outcome: 'started', task: store.tasks.get(taskId)!, runId: run.run.id, sessionId }
    }
    const deps: GoalLeadDeps = {
        store,
        isPilotUser: () => true,
        startTask,
        continueTask: async () => ({ outcome: 'unavailable', message: 'no' }),
        cancelTask: async (taskId) => {
            const run = store.tasks.getActiveRun(taskId)
            if (run) store.tasks.finishRun(run.id, { status: 'canceled', column: 'ready' })
            return { outcome: 'canceled', task: store.tasks.get(taskId)! }
        },
        getSession: (sessionId) => sessions.get(sessionId) ?? null,
        sendMessage: async (sessionId, text) => { sent.push({ sessionId, text }) },
        answerRequest: async () => {},
        mergePull: async (taskId, namespace) => {
            merged.push(taskId)
            const task = store.tasks.get(taskId)!
            const pull = { ...(task.pullRequest as TaskPullRequest), state: 'merged' as const, mergeCommitSha: 'abc' }
            store.tasks.setPullRequest(taskId, namespace, pull)
            return { ok: true, pull }
        },
        getDeployer: () => null,
        notify: (_goal, title) => { notes.push(title) },
        publishGoal: () => {},
        publishTask: () => {},
        wakeDebounceMs: 60_000,
        ...overrides
    }
    const lead = new GoalLead(deps)
    return { store, user, lead, sessions, sent, started, merged, notes }
}

const pull = (number: number, checks: TaskPullRequest['checks'] = 'passing'): TaskPullRequest => ({
    url: `https://github.com/o/r/pull/${number}`,
    number,
    state: 'open',
    title: 'PR',
    headBranch: 'b',
    baseBranch: 'main',
    isDraft: false,
    mergeable: true,
    checks,
    checkedAt: 1
})

async function confirmedGoal(ctx: ReturnType<typeof setup>) {
    const created = await ctx.lead.create('default', ctx.user, {
        workspaceUserId: ctx.user.id, text: 'Show weekly usage', machineId: 'm1', workdir: '/repo', spawn: { flavor: 'claude' }
    })
    if (!created.ok) throw new Error(created.error)
    ctx.lead.writeBrief(created.value, { goal: 'Usage on the console', accept: '1. visible', dont: 'usage reader' })
    const confirmed = ctx.lead.confirmBrief(ctx.store.taskGoals.get(created.value.id)!, 2)
    if (!confirmed.ok) throw new Error(confirmed.error)
    await ctx.lead.flush(created.value.id)
    ctx.sent.length = 0
    return ctx.store.taskGoals.get(created.value.id)!
}

describe('GoalLead', () => {
    it('starts the lead with the owner\'s words and opens no card before the brief is confirmed', async () => {
        const ctx = setup()
        const created = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id, text: 'Show weekly usage', machineId: 'm1', workdir: '/repo', spawn: { flavor: 'claude' }
        })
        expect(created.ok).toBe(true)
        if (!created.ok) return
        const leadTask = ctx.store.tasks.get(created.value.leadTaskId)!
        expect(leadTask.isolation).toBe('simple')
        expect(ctx.started[0].taskId).toBe(leadTask.id)
        expect(parseGoalLeadMessage(ctx.started[0].prompt ?? '')).toEqual({ kind: 'kickoff', text: 'Show weekly usage' })

        const early = await ctx.lead.createCard(created.value, { title: 'Card', prompt: 'Do it' })
        expect(early.ok).toBe(false)
        ctx.lead.writeBrief(created.value, { goal: 'g', accept: 'a', dont: 'd' })
        const goal = ctx.store.taskGoals.get(created.value.id)!
        expect(goal.status).toBe('aligning')
        expect(goal.brief?.goal).toBe('g')
        expect(ctx.lead.confirmBrief(goal, 3).ok).toBe(true)
        const active = ctx.store.taskGoals.get(goal.id)!
        expect(active.status).toBe('active')
        expect(active.grantLevel).toBe(3)
        const card = await ctx.lead.createCard(active, { title: 'Card', prompt: 'Do it' })
        expect(card.ok).toBe(true)
        expect(ctx.store.taskGoals.get(goal.id)!.taskIds).toHaveLength(1)
    })

    it('caps running cards and the card budget', async () => {
        const ctx = setup()
        let goal = await confirmedGoal(ctx)
        for (let i = 0; i < 3; i += 1) {
            expect((await ctx.lead.createCard(goal, { title: `C${i}`, prompt: 'p' })).ok).toBe(true)
            goal = ctx.store.taskGoals.get(goal.id)!
        }
        const fourth = await ctx.lead.createCard(goal, { title: 'C3', prompt: 'p' })
        expect(fourth.ok).toBe(false)
        if (!fourth.ok) expect(fourth.error).toContain('running')

        db(ctx.store).prepare('UPDATE task_goals SET card_budget = 3 WHERE id = ?').run(goal.id)
        for (const taskId of goal.taskIds) {
            const run = ctx.store.tasks.getActiveRun(taskId)!
            ctx.store.tasks.finishRun(run.id, { status: 'completed', column: 'review' })
        }
        const over = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'C3', prompt: 'p' })
        expect(over.ok).toBe(false)
        if (!over.ok) expect(over.error).toContain('cards of this goal are used')
    })

    it('wakes the lead once for a burst of card changes, with the brief in front', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        const card = await ctx.lead.createCard(goal, { title: 'Usage column', prompt: 'p' })
        if (!card.ok) throw new Error(card.error)
        const task = () => ctx.store.tasks.get(card.value.taskId) as StoredTask

        ctx.lead.onTaskChanged(task())
        expect(ctx.store.taskGoals.listEvents(goal.id)).toHaveLength(0)

        // A prompt the lead may not approve is the owner's: it does not wake the lead.
        const session = ctx.sessions.get(task().currentSessionId!)!
        session.requests = { r1: { tool: 'Bash', arguments: { command: 'git push' } } }
        ctx.lead.onTaskChanged(task())
        expect(ctx.store.taskGoals.listEvents(goal.id)).toHaveLength(0)
        session.requests = {}

        const run = ctx.store.tasks.getActiveRun(card.value.taskId)!
        ctx.store.tasks.finishRun(run.id, { status: 'completed', column: 'review' })
        ctx.lead.onTaskChanged(task())
        // The column moved but the turn is still closing: not news yet.
        expect(ctx.store.taskGoals.listEvents(goal.id)).toHaveLength(0)
        session.thinking = false
        ctx.lead.onTaskChanged(task())
        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', pull(7))
        ctx.lead.onTaskChanged(task())
        ctx.lead.onTaskChanged(task())
        expect(ctx.store.taskGoals.listEvents(goal.id)).toHaveLength(2)

        expect(await ctx.lead.flush(goal.id)).toBe('sent')
        expect(ctx.sent).toHaveLength(1)
        const leadSession = ctx.store.tasks.get(goal.leadTaskId)!.currentSessionId
        expect(ctx.sent[0].sessionId).toBe(leadSession!)
        expect(ctx.sent[0].text.startsWith(GOAL_EVENT_MARKER)).toBe(true)
        expect(ctx.sent[0].text).toContain('要达成什么: Usage on the console')
        expect(ctx.sent[0].text).toContain('PR #7 open')
        expect(ctx.store.taskGoals.listEvents(goal.id)).toHaveLength(0)
        ctx.lead.stop()
    })

    it('pauses the goal when the daily wakes run out', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        db(ctx.store).prepare('UPDATE task_goals SET wake_day = ?, wakes = ? WHERE id = ?')
            .run(goalWakeDay(Date.now()), TASK_GOAL_DAILY_WAKES, goal.id)
        ctx.store.taskGoals.enqueueEvent(goal.id, 'something')
        expect(await ctx.lead.flush(goal.id)).toBe('held')
        expect(ctx.store.taskGoals.get(goal.id)!.status).toBe('paused')
        expect(ctx.sent).toHaveLength(0)
        expect(ctx.notes).toContain('目标暂停了')

        // Continue gives a fresh allowance: the held events go out.
        expect(ctx.lead.resume(ctx.store.taskGoals.get(goal.id)!).ok).toBe(true)
        expect(await ctx.lead.flush(goal.id)).toBe('sent')
        expect(ctx.store.taskGoals.get(goal.id)!.status).toBe('active')
        ctx.lead.stop()
    })

    it('merges on green within the grant, and asks the owner below it', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        const card = await ctx.lead.createCard(goal, { title: 'Card', prompt: 'p' })
        if (!card.ok) throw new Error(card.error)

        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', pull(8, 'failing'))
        const red = await ctx.lead.mergeCard(ctx.store.taskGoals.get(goal.id)!, card.value.taskId, 'lead')
        expect(red.ok).toBe(false)

        // No CI result is not green: the owner decides, even at grant ②.
        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', pull(8, 'none'))
        const noCi = await ctx.lead.mergeCard(ctx.store.taskGoals.get(goal.id)!, card.value.taskId, 'lead')
        expect(noCi.ok && noCi.value.outcome).toBe('asked')
        expect(ctx.merged).toEqual([])
        ctx.store.taskGoals.resolveAllAsks(goal.id)

        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', pull(8))
        ctx.lead.setGrant(ctx.store.taskGoals.get(goal.id)!, 1)
        const asked = await ctx.lead.mergeCard(ctx.store.taskGoals.get(goal.id)!, card.value.taskId, 'lead')
        expect(asked.ok && asked.value.outcome).toBe('asked')
        expect(ctx.merged).toEqual([])
        const ask = ctx.store.taskGoals.get(goal.id)!.asks[0]
        expect(ask.kind).toBe('merge')
        // Asking twice leaves one button.
        await ctx.lead.mergeCard(ctx.store.taskGoals.get(goal.id)!, card.value.taskId, 'lead')
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toHaveLength(1)

        expect((await ctx.lead.answerAsk(ctx.store.taskGoals.get(goal.id)!, ask.id, 'approve')).ok).toBe(true)
        expect(ctx.merged).toEqual([card.value.taskId])
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toHaveLength(0)
        ctx.lead.stop()
    })

    it('takes the lead\'s calls only with the key the runner gave the lead', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        const sessionId = ctx.store.tasks.get(goal.leadTaskId)!.currentSessionId!
        const marker = ctx.store.taskGoals.leadMarker(goal.id)!
        expect(marker.startsWith(`${goal.id}:`)).toBe(true)
        expect(ctx.lead.resolveLead(sessionId, 'default', marker).ok).toBe(true)
        // Knowing the session id and holding the CLI token is not enough.
        expect(ctx.lead.resolveLead(sessionId, 'default', '').ok).toBe(false)
        expect(ctx.lead.resolveLead(sessionId, 'default', `${goal.id}:guess`).ok).toBe(false)
        expect(ctx.lead.resolveLead(sessionId, 'other', marker).ok).toBe(false)
        expect(JSON.stringify(ctx.store.taskGoals.get(goal.id))).not.toContain(marker.split(':')[1])
        ctx.lead.stop()
    })

    it('answers only the prompts the owner would not need to see', () => {
        const worktree = '/repo/.wt/a'
        expect(leadMayAnswer({ tool: 'AskUserQuestion', arguments: {} }, 'approve', worktree)).toBe(true)
        expect(leadMayAnswer({ tool: 'Edit', arguments: { file_path: '/repo/.wt/a/src/x.ts' } }, 'approve', worktree)).toBe(true)
        expect(leadMayAnswer({ tool: 'Edit', arguments: { file_path: '/repo/.wt/ab/x.ts' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Write', arguments: { file_path: '/home/u/.dugong/settings.json' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Bash', arguments: { command: 'git push' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Bash', arguments: { command: 'git push' } }, 'deny', worktree)).toBe(true)
        expect(leadMayAnswer({ tool: 'Edit', arguments: { file_path: '/repo/.wt/a/../../secret' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Glob', arguments: { pattern: '**/*.ts' } }, 'approve', worktree)).toBe(true)
        expect(leadMayAnswer({ tool: 'Glob', arguments: { pattern: '/home/u/.ssh/*' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Glob', arguments: { pattern: '../../**' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Grep', arguments: { pattern: 'x', path: 'src', glob: '../**' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Write', arguments: { file_path: '/repo/.wt/a/.claude/settings.local.json' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Write', arguments: { file_path: '/repo/.wt/a/.git' } }, 'approve', worktree)).toBe(false)
        expect(leadMayAnswer({ tool: 'Read', arguments: { file_path: '/repo/.wt/a/.claude/settings.json' } }, 'approve', worktree)).toBe(true)
        expect(leadMayAnswer({ tool: 'Bash', arguments: { command: 'python3 -m pytest -q' } }, 'approve', worktree)).toBe(true)
    })

    it('deploys at grant ③ only when the build carries nothing but this goal\'s merges', async () => {
        const live = 'a'.repeat(40)
        const goalMerge = 'b'.repeat(40)
        let between = [goalMerge]
        const confirmed: string[] = []
        const ctx = setup({
            getDeployer: () => ({
                matchesPullUrl: () => true,
                startCheckForPull: async () => ({ ok: true, run: { id: 'run-1' } }),
                confirm: async (runId) => { confirmed.push(runId); return { ok: true } },
                listRuns: () => [{
                    id: 'run-1', status: 'ready', scope: 'web', baseCommit: live, commit: goalMerge,
                    pulls: [{ url: 'https://github.com/o/r/pull/9', number: 9 }]
                } as never],
                commitsBetween: () => between
            })
        })
        const goal = await confirmedGoal(ctx)
        ctx.lead.setGrant(ctx.store.taskGoals.get(goal.id)!, 3)
        const card = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Card', prompt: 'p' })
        if (!card.ok) throw new Error(card.error)
        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', { ...pull(9), state: 'merged', mergeCommitSha: goalMerge })

        // Someone merged by hand in between: that ships too, so the owner decides.
        between = [goalMerge, 'c'.repeat(40)]
        const asked = await ctx.lead.deploy(ctx.store.taskGoals.get(goal.id)!, 'run-1', 'lead')
        expect(asked.ok && asked.value.outcome).toBe('asked')
        expect(confirmed).toEqual([])

        between = [goalMerge]
        const shipped = await ctx.lead.deploy(ctx.store.taskGoals.get(goal.id)!, 'run-1', 'lead')
        expect(shipped.ok && shipped.value.outcome).toBe('deploying')
        expect(confirmed).toEqual(['run-1'])
        ctx.lead.stop()
    })

    it('finishes only by the owner, letting open cards go or stopping them, and reopens with the lowest grant', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        const kept = await ctx.lead.createCard(goal, { title: 'Still running', prompt: 'p' })
        if (!kept.ok) throw new Error(kept.error)
        const handedOver = await ctx.lead.createCard(goal, { title: 'In review', prompt: 'p' })
        if (!handedOver.ok) throw new Error(handedOver.error)
        ctx.store.tasks.move(handedOver.value.taskId, 'default', 'review')
        expect(ctx.lead.askOwner(goal, 'Allow pytest?', '').ok).toBe(true)
        expect(ctx.lead.markReady(ctx.store.taskGoals.get(goal.id)!, 'all done').ok).toBe(true)
        expect(ctx.store.taskGoals.get(goal.id)!.status).toBe('review')
        // Handing over closes the lead's own open questions.
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toEqual([])

        const finished = await ctx.lead.finish(ctx.store.taskGoals.get(goal.id)!, false)
        expect(finished.ok).toBe(true)
        const done = ctx.store.taskGoals.get(goal.id)!
        expect(done.status).toBe('done')
        expect(ctx.store.tasks.getActiveRun(kept.value.taskId)).not.toBeNull()
        // A card in review was not open: it stays with the goal, untouched.
        expect(done.taskIds).toEqual([handedOver.value.taskId])
        expect(ctx.store.tasks.get(handedOver.value.taskId)!.column).toBe('review')
        expect(ctx.store.tasks.get(goal.leadTaskId)!.column).toBe('done')

        const reopened = await ctx.lead.reopen(done)
        expect(reopened.ok).toBe(true)
        const back = ctx.store.taskGoals.get(goal.id)!
        expect(back.status).toBe('active')
        expect(back.grantLevel).toBe(1)
        ctx.lead.stop()
    })

    it('supports agy goal leads with gemini-4-neon-xhigh and spawns concurrent agy cards with always-proceed', async () => {
        const ctx = setup()
        const created = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id,
            text: '制作产品发布 PPT',
            machineId: 'm1',
            workdir: '/repo',
            spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh', permissionMode: 'auto' }
        })
        expect(created.ok).toBe(true)
        if (!created.ok) return

        const leadTask = ctx.store.tasks.get(created.value.leadTaskId)!
        expect(leadTask.spawn).toEqual({
            flavor: 'agy',
            model: 'gemini-4-neon-xhigh',
            permissionMode: 'always-proceed'
        })

        // Unsupported flavors remain rejected.
        const rejected = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id,
            text: 'Try codex',
            machineId: 'm1',
            workdir: '/repo',
            spawn: { flavor: 'codex' }
        })
        expect(rejected.ok).toBe(false)
        if (!rejected.ok) expect(rejected.status).toBe(400)

        ctx.lead.writeBrief(created.value, { goal: '完成 15 页 PPT', accept: '1. 结构清晰 2. 导出成品', dont: '不要删原素材' })
        expect(ctx.lead.confirmBrief(ctx.store.taskGoals.get(created.value.id)!, 1).ok).toBe(true)

        let goal = ctx.store.taskGoals.get(created.value.id)!
        for (let i = 1; i <= 3; i += 1) {
            const card = await ctx.lead.createCard(goal, { title: `轨道 ${i}`, prompt: `在 track-${i}/ 下产出内容` })
            expect(card.ok).toBe(true)
            if (!card.ok) return
            const task = ctx.store.tasks.get(card.value.taskId)!
            expect(task.spawn).toEqual({
                flavor: 'agy',
                model: 'gemini-4-neon-xhigh',
                permissionMode: 'always-proceed'
            })
            expect(task.isolation).toBe('worktree')
            goal = ctx.store.taskGoals.get(goal.id)!
        }

        // Concurrency cap of 3 running cards still holds for agy goals.
        const fourth = await ctx.lead.createCard(goal, { title: '轨道 4', prompt: '超限' })
        expect(fourth.ok).toBe(false)
        if (!fourth.ok) expect(fourth.error).toContain('running')

        expect(resolveGoalLeadPermissionMode({ flavor: 'agy', permissionMode: 'acceptEdits' })).toBe('always-proceed')
        expect(resolveGoalLeadPermissionMode({ flavor: 'agy', permissionMode: 'request-review' })).toBe('request-review')
        expect(resolveGoalLeadPermissionMode({ flavor: 'claude' })).toBe('default')
        expect(resolveGoalCardPermissionMode('agy')).toBe('always-proceed')
        expect(resolveGoalCardPermissionMode('claude')).toBe('acceptEdits')
        ctx.lead.stop()
    })

    it('auto-selects simple isolation for non-Git directories, preserves worktree default for Git repos, and allows simple-card approvals within workdir', async () => {
        const answers: Array<{ sessionId: string; requestId: string; decision: 'approve' | 'deny' }> = []
        const ctx = setup({
            isGitRepo: async (_machineId, workdir) => workdir === '/repo/git-app',
            answerRequest: async (sessionId, requestId, decision) => {
                answers.push({ sessionId, requestId, decision })
            }
        })

        // 1. Non-Git directory auto-resolves to simple isolation.
        const plainCreated = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id,
            text: '并行制作 PPT 方案',
            machineId: 'm1',
            workdir: '/repo/slides',
            spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh' }
        })
        expect(plainCreated.ok).toBe(true)
        if (!plainCreated.ok) return
        expect(plainCreated.value.isolation).toBe('simple')
        expect(ctx.started[0].prompt).toContain('isolation: simple')
        expect(ctx.started[0].prompt).toContain('non-overlapping subdirectory')

        ctx.lead.writeBrief(plainCreated.value, { goal: '输出终版 PPT', accept: '1. 视觉统一', dont: '不要改动 raw/' })
        expect(ctx.lead.confirmBrief(ctx.store.taskGoals.get(plainCreated.value.id)!, 1).ok).toBe(true)
        await ctx.lead.flush(plainCreated.value.id)
        ctx.sent.length = 0

        const simpleCard = await ctx.lead.createCard(ctx.store.taskGoals.get(plainCreated.value.id)!, {
            title: '轨道 A',
            prompt: '只在 track-a/ 写入大纲和页面'
        })
        expect(simpleCard.ok).toBe(true)
        if (!simpleCard.ok) return
        const simpleTask = ctx.store.tasks.get(simpleCard.value.taskId)!
        expect(simpleTask.isolation).toBe('simple')
        expect(simpleTask.worktreePath).toBeNull()
        expect(cardWorkingDir(simpleTask)).toBe('/repo/slides')

        // Lead may approve file edits inside task.workdir for simple cards, but not outside or control files.
        const session = ctx.sessions.get(simpleTask.currentSessionId!)!
        session.requests = {
            reqIn: { tool: 'Write', arguments: { file_path: '/repo/slides/track-a/deck.md' } },
            reqOut: { tool: 'Write', arguments: { file_path: '/repo/other/secret.md' } },
            reqCtrl: { tool: 'Write', arguments: { file_path: '/repo/slides/.dugong/settings.json' } }
        }
        ctx.lead.onTaskChanged(simpleTask)
        expect(ctx.store.taskGoals.listEvents(plainCreated.value.id)).toHaveLength(1)
        expect(ctx.store.taskGoals.listEvents(plainCreated.value.id)[0].text).toContain('reqIn')
        expect(ctx.store.taskGoals.listEvents(plainCreated.value.id)[0].text).not.toContain('reqOut')

        expect((await ctx.lead.answerCard(ctx.store.taskGoals.get(plainCreated.value.id)!, {
            taskId: simpleTask.id, requestId: 'reqIn', decision: 'approve'
        })).ok).toBe(true)
        expect((await ctx.lead.answerCard(ctx.store.taskGoals.get(plainCreated.value.id)!, {
            taskId: simpleTask.id, requestId: 'reqOut', decision: 'approve'
        })).ok).toBe(false)
        expect((await ctx.lead.answerCard(ctx.store.taskGoals.get(plainCreated.value.id)!, {
            taskId: simpleTask.id, requestId: 'reqCtrl', decision: 'approve'
        })).ok).toBe(false)
        expect(answers).toEqual([{ sessionId: simpleTask.currentSessionId!, requestId: 'reqIn', decision: 'approve' }])

        // 2. Git repo still defaults to worktree, while allowing per-card simple override.
        const gitCreated = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id,
            text: '重构检索模块',
            machineId: 'm1',
            workdir: '/repo/git-app',
            spawn: { flavor: 'claude' }
        })
        expect(gitCreated.ok).toBe(true)
        if (!gitCreated.ok) return
        expect(gitCreated.value.isolation).toBe('worktree')
        ctx.lead.writeBrief(gitCreated.value, { goal: 'g', accept: 'a', dont: 'd' })
        expect(ctx.lead.confirmBrief(ctx.store.taskGoals.get(gitCreated.value.id)!, 2).ok).toBe(true)

        const wtCard = await ctx.lead.createCard(ctx.store.taskGoals.get(gitCreated.value.id)!, { title: 'Default WT', prompt: 'p' })
        const overrideSimple = await ctx.lead.createCard(ctx.store.taskGoals.get(gitCreated.value.id)!, {
            title: 'Explicit simple', prompt: 'p', isolation: 'simple'
        })
        expect(wtCard.ok && overrideSimple.ok).toBe(true)
        if (!wtCard.ok || !overrideSimple.ok) return
        const wtTask = ctx.store.tasks.get(wtCard.value.taskId)!
        expect(wtTask.isolation).toBe('worktree')
        // Worktree card without an attached worktreePath must still fail closed (never approve writes to source repo).
        expect(cardWorkingDir(wtTask)).toBeNull()
        expect(ctx.store.tasks.get(overrideSimple.value.taskId)!.isolation).toBe('simple')
        ctx.lead.stop()
    })

    it('detectMachineGitRepo detects repos, nested dirs, linked worktrees, non-Git dirs, and fallback checks', async () => {
        const tree: Record<string, Array<{ name: string; type: string }>> = {
            '/work': [
                { name: 'repo', type: 'directory' },
                { name: 'plain', type: 'directory' },
                { name: 'wt', type: 'directory' }
            ],
            '/work/repo': [
                { name: '.git', type: 'directory' },
                { name: 'sub', type: 'directory' }
            ],
            '/work/repo/sub': [{ name: 'index.ts', type: 'file' }],
            '/work/wt': [{ name: '.git', type: 'file' }],
            '/work/plain': [{ name: 'deck.pptx', type: 'file' }]
        }
        const listDir = async (path: string) =>
            tree[path] ? { success: true, entries: tree[path] } : { success: false }
        const noPaths = async () => ({})

        expect(await detectMachineGitRepo(listDir, noPaths, '/work/repo', ['/work'])).toBe(true)
        expect(await detectMachineGitRepo(listDir, noPaths, '/work/repo/sub', ['/work'])).toBe(true)
        expect(await detectMachineGitRepo(listDir, noPaths, '/work/wt', ['/work'])).toBe(true)
        expect(await detectMachineGitRepo(listDir, noPaths, '/work/plain', ['/work'])).toBe(false)

        // When directory browsing is disabled, falls back to checkPathsExist on `<workdir>/.git`.
        const disabledList = async () => ({ success: false })
        expect(await detectMachineGitRepo(disabledList, async (paths) => ({ [paths[0]]: false }), '/work/plain')).toBe(false)
        expect(await detectMachineGitRepo(disabledList, async (paths) => ({ [paths[0]]: true }), '/work/repo')).toBe(true)
        expect(await detectMachineGitRepo(disabledList, async () => { throw new Error('offline') }, '/work/plain')).toBeNull()
    })

    it('does not count done or archived cards with lingering active runs against TASK_GOAL_MAX_RUNNING', async () => {
        const ctx = setup()
        let goal = await confirmedGoal(ctx)
        const openedIds: string[] = []
        for (let i = 0; i < 3; i += 1) {
            const card = await ctx.lead.createCard(goal, { title: `Card ${i + 1}`, prompt: 'p' })
            expect(card.ok).toBe(true)
            if (!card.ok) return
            openedIds.push(card.value.taskId)
            goal = ctx.store.taskGoals.get(goal.id)!
        }

        // All 3 unfinished cards are actively running -> 4th card is strictly blocked.
        const blocked = await ctx.lead.createCard(goal, { title: 'Card 4 blocked', prompt: 'p' })
        expect(blocked.ok).toBe(false)
        if (!blocked.ok) {
            expect(blocked.status).toBe(409)
            expect(blocked.error).toContain('3 cards are running')
        }
        expect(ctx.lead.context(goal)).toContain('3 running')
        expect(ctx.lead.describe(goal).cards.filter((c) => 'running' in c && c.running)).toHaveLength(3)

        // Card 0: normal move to `done` (now settles its active run automatically).
        ctx.store.tasks.move(openedIds[0], 'default', 'done')
        // Card 1: simulate a legacy DB row stuck in `done` with an unsettled running run.
        db(ctx.store).prepare("UPDATE tasks SET column_id = 'done' WHERE id = ?").run(openedIds[1])
        // Card 2: archive a card while its run row is still marked running.
        ctx.store.tasks.archive(openedIds[2], 'default')
        expect(ctx.store.tasks.getActiveRun(openedIds[0])).toBeNull()
        expect(ctx.store.tasks.getActiveRun(openedIds[1])).not.toBeNull()
        expect(ctx.store.tasks.getActiveRun(openedIds[2])).not.toBeNull()

        goal = ctx.store.taskGoals.get(goal.id)!
        expect(ctx.lead.context(goal)).toContain('0 running')
        const described = ctx.lead.describe(goal)
        expect(described.cards.every((c) => 'running' in c && c.running === false)).toBe(true)

        // Opening new cards succeeds again until 3 unfinished active cards are running.
        for (let i = 4; i <= 6; i += 1) {
            const next = await ctx.lead.createCard(goal, { title: `Card ${i}`, prompt: 'p' })
            expect(next.ok).toBe(true)
            goal = ctx.store.taskGoals.get(goal.id)!
        }
        expect(ctx.lead.context(goal)).toContain('3 running')
        const seventh = await ctx.lead.createCard(goal, { title: 'Card 7 blocked', prompt: 'p' })
        expect(seventh.ok).toBe(false)
        if (!seventh.ok) {
            expect(seventh.status).toBe(409)
            expect(seventh.error).toContain('3 cards are running')
        }
        ctx.lead.stop()
    })

    it('formats coded task errors in card events and goal descriptions without leaking internal prefixes', async () => {
        const ctx = setup()
        let goal = await confirmedGoal(ctx)
        const cardA = await ctx.lead.createCard(goal, { title: 'New prefix card', prompt: 'p' })
        const cardB = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Legacy prefix card', prompt: 'p' })
        const cardC = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Raw error card', prompt: 'p' })
        if (!cardA.ok || !cardB.ok || !cardC.ok) throw new Error('failed to open cards')

        const settle = (taskId: string, error: string) => {
            const task = ctx.store.tasks.get(taskId)!
            const session = ctx.sessions.get(task.currentSessionId!)!
            session.thinking = false
            const run = ctx.store.tasks.getActiveRun(taskId)!
            ctx.store.tasks.finishRun(run.id, { status: 'failed', column: 'blocked', error })
            ctx.lead.onTaskChanged(ctx.store.tasks.get(taskId)!)
        }

        settle(cardA.value.taskId, encodeTaskError('run.interrupted'))
        settle(cardB.value.taskId, 'hapi:run.promptUndelivered|socket hung up')
        settle(cardC.value.taskId, 'protected branch hook declined')

        const events = ctx.store.taskGoals.listEvents(goal.id).map((e) => e.text)
        expect(events).toHaveLength(3)
        expect(events[0]).toContain(formatTaskErrorText(encodeTaskError('run.interrupted'), 'zh-CN')!)
        expect(events[0]).not.toContain('dugong:')
        expect(events[1]).toContain(formatTaskErrorText('hapi:run.promptUndelivered|socket hung up', 'zh-CN')!)
        expect(events[1]).not.toContain('hapi:')
        expect(events[2]).toContain('protected branch hook declined')

        goal = ctx.store.taskGoals.get(goal.id)!
        const described = ctx.lead.describe(goal)
        const byId = new Map(described.cards.map((c) => [c.taskId, c]))
        const descA = byId.get(cardA.value.taskId)
        const descB = byId.get(cardB.value.taskId)
        const descC = byId.get(cardC.value.taskId)
        expect(descA && 'lastError' in descA ? descA.lastError : null).toBe(formatTaskErrorText(encodeTaskError('run.interrupted'), 'zh-CN'))
        expect(descB && 'lastError' in descB ? descB.lastError : null).toBe(formatTaskErrorText('hapi:run.promptUndelivered|socket hung up', 'zh-CN'))
        expect(descC && 'lastError' in descC ? descC.lastError : null).toBe('protected branch hook declined')
        ctx.lead.stop()
    })

    it('auto-closes open deploy asks once a deploy run leaves ready (deploying, watching, terminal, or missing) while keeping ready asks', async () => {
        const publishedGoals: string[] = []
        let runs: Array<{ id: string; status: string; pulls: Array<{ url: string; number: number }> }> = [
            { id: 'run-done', status: 'done', pulls: [{ url: 'https://github.com/o/r/pull/1', number: 1 }] },
            { id: 'run-failed', status: 'failed', pulls: [{ url: 'https://github.com/o/r/pull/2', number: 2 }] },
            { id: 'run-superseded', status: 'superseded', pulls: [{ url: 'https://github.com/o/r/pull/3', number: 3 }] },
            { id: 'run-rolled-back', status: 'rolled_back', pulls: [{ url: 'https://github.com/o/r/pull/4', number: 4 }] },
            { id: 'run-cancelled', status: 'cancelled', pulls: [{ url: 'https://github.com/o/r/pull/5', number: 5 }] },
            { id: 'run-ready', status: 'ready', pulls: [{ url: 'https://github.com/o/r/pull/6', number: 6 }] },
            { id: 'run-deploying', status: 'deploying', pulls: [{ url: 'https://github.com/o/r/pull/7', number: 7 }] },
            { id: 'run-watching', status: 'watching', pulls: [{ url: 'https://github.com/o/r/pull/8', number: 8 }] }
        ]
        const ctx = setup({
            publishGoal: (goal) => { publishedGoals.push(goal.id) },
            getDeployer: () => ({
                matchesPullUrl: () => true,
                startCheckForPull: async () => ({ ok: true, run: { id: 'run-ready' } }),
                confirm: async () => ({ ok: true }),
                listRuns: () => runs as never,
                commitsBetween: () => null
            })
        })
        const goal = await confirmedGoal(ctx)
        for (const runId of ['run-done', 'run-failed', 'run-superseded', 'run-rolled-back', 'run-cancelled', 'run-missing', 'run-ready', 'run-deploying', 'run-watching']) {
            ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: `部署 ${runId}`, detail: '检查都过了', runId })
        }
        ctx.store.taskGoals.addAsk(goal.id, { kind: 'ask', title: '确认方案', detail: '请看一眼' })
        publishedGoals.length = 0

        ctx.lead.onDeploysChanged()

        const remaining = ctx.store.taskGoals.get(goal.id)!.asks
        expect(remaining.filter((ask) => ask.kind === 'deploy').map((ask) => ask.runId)).toEqual(['run-ready'])
        expect(remaining.filter((ask) => ask.kind === 'ask')).toHaveLength(1)
        expect(publishedGoals).toContain(goal.id)

        // When run-ready transitions to deploying (e.g. confirmed from the deploy page), onDeploysChanged closes its ask immediately.
        publishedGoals.length = 0
        runs = runs.map((entry) => entry.id === 'run-ready' ? { ...entry, status: 'deploying' } : entry)
        ctx.lead.onDeploysChanged()
        expect(ctx.store.taskGoals.get(goal.id)!.asks.filter((ask) => ask.kind === 'deploy')).toEqual([])
        expect(publishedGoals).toContain(goal.id)

        // On hub startup, GoalLead.start() also sweeps any leftover deploying/watching deploy asks.
        ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: '部署 run-watching', detail: '检查都过了', runId: 'run-watching' })
        publishedGoals.length = 0
        ctx.lead.start()
        expect(ctx.store.taskGoals.get(goal.id)!.asks.filter((ask) => ask.kind === 'deploy')).toEqual([])
        expect(publishedGoals).toContain(goal.id)
        ctx.lead.stop()
    })

    it('returns clear Chinese messages for non-ready deploy runs and auto-cleans stale asks on click (including deploying/watching)', async () => {
        const publishedGoals: string[] = []
        let runs: Array<{ id: string; status: string; pulls: Array<{ url: string; number: number }> }> = []
        const ctx = setup({
            publishGoal: (goal) => { publishedGoals.push(goal.id) },
            getDeployer: () => ({
                matchesPullUrl: () => true,
                startCheckForPull: async () => ({ ok: true, queued: true, message: '当前部署正在进行（#36，上线观测中），已加入待部署队列，结束后将自动合并补查' }),
                confirm: async () => ({ ok: true }),
                listRuns: () => runs as never,
                commitsBetween: () => null
            })
        })
        const goal = await confirmedGoal(ctx)
        const card = await ctx.lead.createCard(goal, { title: 'Card', prompt: 'p' })
        if (!card.ok) throw new Error(card.error)
        const prUrl = 'https://github.com/o/r/pull/42'
        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', { ...pull(42), url: prUrl, state: 'open', checks: 'passing' })

        // Merging when deploy channel is busy reports queued status cleanly instead of "no deploy check".
        const merged = await ctx.lead.mergeCard(ctx.store.taskGoals.get(goal.id)!, card.value.taskId, 'owner')
        expect(merged.ok).toBe(true)
        if (!merged.ok) throw new Error(merged.error)
        expect(merged.value.deploy).toContain('deploy check queued:')
        expect(merged.value.deploy).toContain('已加入待部署队列')

        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', { ...pull(42), url: prUrl, state: 'merged', mergeCommitSha: 'a'.repeat(40) })

        expect(shouldCloseDeployAsk('ready')).toBe(false)
        const expectedCases: Array<{ status: string; terminal: boolean; snippet: string }> = [
            { status: 'checking', terminal: false, snippet: '检查中' },
            { status: 'deploying', terminal: false, snippet: '部署中' },
            { status: 'watching', terminal: false, snippet: '上线观测中' },
            { status: 'done', terminal: true, snippet: '已完成部署' },
            { status: 'failed', terminal: true, snippet: '检查或部署已失败' },
            { status: 'rolled_back', terminal: true, snippet: '已回滚' },
            { status: 'superseded', terminal: true, snippet: '已被更新版本替代' },
            { status: 'cancelled', terminal: true, snippet: '已取消' }
        ]

        for (const testCase of expectedCases) {
            expect(isTerminalDeployRunStatus(testCase.status)).toBe(testCase.terminal)
            expect(shouldCloseDeployAsk(testCase.status)).toBe(true)
            expect(formatNonReadyDeployRunMessage(testCase.status)).toContain(testCase.snippet)

            const runId = `run-${testCase.status}`
            runs = [{ id: runId, status: testCase.status, pulls: [{ url: prUrl, number: 42 }] }]
            const ask = ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: '部署 #42', detail: '检查都过了', runId })
            publishedGoals.length = 0

            const result = await ctx.lead.answerAsk(ctx.store.taskGoals.get(goal.id)!, ask.id, 'approve')
            expect(result.ok).toBe(false)
            if (!result.ok) {
                expect(result.status).toBe(409)
                expect(result.error).toContain(testCase.snippet)
                expect(result.error).not.toContain('not ready')
            }

            const openRunIds = ctx.store.taskGoals.get(goal.id)!.asks.map((entry) => entry.runId)
            expect(openRunIds).not.toContain(runId)
            expect(publishedGoals).toContain(goal.id)
        }

        // Direct deploy() call on a watching or terminal run also returns Chinese and cleans up its stale ask.
        runs = [{ id: 'run-direct-watching', status: 'watching', pulls: [{ url: prUrl, number: 42 }] }]
        ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: '部署 #42', detail: '', runId: 'run-direct-watching' })
        publishedGoals.length = 0
        const directWatching = await ctx.lead.deploy(ctx.store.taskGoals.get(goal.id)!, 'run-direct-watching', 'lead')
        expect(directWatching.ok).toBe(false)
        if (!directWatching.ok) {
            expect(directWatching.status).toBe(409)
            expect(directWatching.error).toContain('上线观测中')
        }
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toEqual([])
        expect(publishedGoals).toContain(goal.id)

        runs = [{ id: 'run-direct-done', status: 'done', pulls: [{ url: prUrl, number: 42 }] }]
        ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: '部署 #42', detail: '', runId: 'run-direct-done' })
        publishedGoals.length = 0
        const direct = await ctx.lead.deploy(ctx.store.taskGoals.get(goal.id)!, 'run-direct-done', 'lead')
        expect(direct.ok).toBe(false)
        if (!direct.ok) {
            expect(direct.status).toBe(409)
            expect(direct.error).toContain('已完成部署')
            expect(direct.error).not.toContain('not ready')
        }
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toEqual([])
        expect(publishedGoals).toContain(goal.id)

        // Clicking a deploy ask whose run no longer exists closes the stale ask and returns Chinese 404.
        runs = []
        const missingAsk = ctx.store.taskGoals.addAsk(goal.id, { kind: 'deploy', title: '部署 #99', detail: '', runId: 'run-gone' })
        publishedGoals.length = 0
        const missingRes = await ctx.lead.answerAsk(ctx.store.taskGoals.get(goal.id)!, missingAsk.id, 'approve')
        expect(missingRes.ok).toBe(false)
        if (!missingRes.ok) {
            expect(missingRes.status).toBe(404)
            expect(missingRes.error).toContain('不存在')
        }
        expect(ctx.store.taskGoals.get(goal.id)!.asks).toEqual([])
        expect(publishedGoals).toContain(goal.id)
        ctx.lead.stop()
    })

    it('unarchives a previously archived lead task when reopening a done goal', async () => {
        const ctx = setup()
        const created = await ctx.lead.create('default', ctx.user, {
            workspaceUserId: ctx.user.id,
            title: 'Recover archived lead',
            text: 'finish goal',
            machineId: 'm1',
            workdir: '/repo',
            spawn: { flavor: 'claude' }
        })
        if (!created.ok) throw new Error(created.error)
        const finished = await ctx.lead.finish(ctx.store.taskGoals.get(created.value.id)!, false)
        expect(finished.ok).toBe(true)

        // Simulate a legacy archived lead card before reopening.
        ctx.store.tasks.archive(created.value.leadTaskId, 'default')
        expect(ctx.store.tasks.get(created.value.leadTaskId)?.archivedAt).not.toBeNull()

        const reopened = await ctx.lead.reopen(ctx.store.taskGoals.get(created.value.id)!)
        expect(reopened.ok).toBe(true)
        expect(ctx.store.tasks.get(created.value.leadTaskId)?.archivedAt).toBeNull()
        expect(ctx.store.tasks.get(created.value.leadTaskId)?.column).toBe('ready')
        ctx.lead.stop()
    })

    it('emits structured onGoalAttention payloads for every owner-intervention milestone, lead permissions, and aligning replies', async () => {
        const notices: GoalAttentionNotice[] = []
        const publishedGoals: string[] = []
        let failDeliver = false
        const ctx = setup({
            onGoalAttention: (notice) => { notices.push(notice) },
            publishGoal: (goal) => { publishedGoals.push(goal.id) },
            sendMessage: async () => {
                if (failDeliver) throw new Error('offline')
            },
            getDeployer: () => ({
                matchesPullUrl: () => true,
                startCheckForPull: async () => ({ ok: true, run: { id: 'run-deploy-1' } }),
                confirm: async () => ({ ok: true }),
                listRuns: () => [{
                    id: 'run-deploy-1',
                    status: 'ready',
                    scope: 'web',
                    baseCommit: 'a'.repeat(40),
                    commit: 'b'.repeat(40),
                    pulls: [{ url: 'https://github.com/o/r/pull/12', number: 12 }]
                } as never],
                commitsBetween: () => ['b'.repeat(40), 'c'.repeat(40)]
            })
        })
        const demoUser = ctx.store.workspaceUsers.create({
            namespace: 'default',
            name: 'DemoOwner',
            paths: ['/workspace/demo-app']
        })
        const created = await ctx.lead.create('default', demoUser, {
            workspaceUserId: demoUser.id,
            title: 'Demo Goal',
            text: 'Ship demo feature',
            machineId: 'm1',
            workdir: '/workspace/demo-app',
            spawn: { flavor: GOAL_LEAD_FLAVORS[0] }
        })
        expect(created.ok).toBe(true)
        if (!created.ok) return
        const goalId = created.value.id
        const leadSessionId = ctx.store.tasks.get(created.value.leadTaskId)!.currentSessionId!
        const leadSession = ctx.sessions.get(leadSessionId)!

        // 1. Lead permission request on lead session -> lead_permission (deduped across repeated updates).
        leadSession.requests = { 'req-lead-1': { tool: 'Bash', arguments: { command: 'rm -rf dist' } } }
        ctx.lead.onLeadSessionUpdated(leadSessionId)
        ctx.lead.onLeadSessionUpdated(leadSessionId)
        expect(notices.filter((n) => n.kind === 'lead_permission')).toHaveLength(1)
        expect(notices.at(-1)).toMatchObject({
            kind: 'lead_permission',
            key: 'req-lead-1',
            urgent: false
        })

        // While permission is open, ready event does not emit duplicate lead_reply.
        ctx.lead.onLeadSessionReady(leadSessionId)
        expect(notices.filter((n) => n.kind === 'lead_reply')).toHaveLength(0)

        // Clearing permission triggers publishGoal for stale-alert pruning.
        publishedGoals.length = 0
        leadSession.requests = {}
        ctx.lead.onLeadSessionUpdated(leadSessionId)
        expect(publishedGoals).toContain(goalId)

        // 2. Aligning lead finishes reply before writing brief -> lead_reply with snippet, deduped on repeat ready.
        ctx.store.messages.addMessage(leadSessionId, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { content: [{ type: 'text', text: '请问需要同时兼容暗黑模式吗？' }] }
                }
            }
        })
        ctx.lead.onLeadSessionReady(leadSessionId)
        ctx.lead.onLeadSessionReady(leadSessionId)
        const replyNotices = notices.filter((n) => n.kind === 'lead_reply')
        expect(replyNotices).toHaveLength(1)
        expect(replyNotices[0]?.body).toContain('请问需要同时兼容暗黑模式吗')
        expect(replyNotices[0]?.urgent).toBe(false)

        // Owner speaking during aligning publishes goal change so downstream clears stale lead_reply.
        publishedGoals.length = 0
        ctx.lead.ownerSpoke(leadSessionId)
        expect(publishedGoals).toContain(goalId)

        // 3. Draft brief -> brief_draft (and subsequent ready does NOT emit lead_reply).
        expect(ctx.lead.writeBrief(ctx.store.taskGoals.get(goalId)!, {
            goal: 'Ship demo',
            accept: 'All tests pass',
            dont: 'Do not break API'
        }).ok).toBe(true)
        expect(notices.at(-1)).toMatchObject({ kind: 'brief_draft', urgent: false })
        ctx.store.messages.addMessage(leadSessionId, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: '已写好说明。' }] } }
            }
        })
        ctx.lead.onLeadSessionReady(leadSessionId)
        expect(notices.filter((n) => n.kind === 'lead_reply')).toHaveLength(1)

        // 4. Confirm brief -> active; pending brief rewrite -> brief_pending.
        expect(ctx.lead.confirmBrief(ctx.store.taskGoals.get(goalId)!, 1).ok).toBe(true)
        await ctx.lead.flush(goalId)
        expect(ctx.lead.writeBrief(ctx.store.taskGoals.get(goalId)!, {
            goal: 'Ship demo v2',
            accept: 'All tests pass',
            dont: 'Do not break API'
        }).ok).toBe(true)
        expect(notices.at(-1)).toMatchObject({ kind: 'brief_pending', urgent: false })
        expect(ctx.lead.rejectBrief(ctx.store.taskGoals.get(goalId)!).ok).toBe(true)

        // 5. Ask owner -> ask; merge ask -> merge_ask (deduped on repeat); deploy ask -> deploy_ask.
        const askRes = ctx.lead.askOwner(ctx.store.taskGoals.get(goalId)!, '确认配色', '是否沿用黑白单红？')
        expect(askRes.ok).toBe(true)
        if (!askRes.ok) return
        expect(notices.at(-1)).toMatchObject({ kind: 'ask', key: askRes.value.askId, urgent: false })

        const card = await ctx.lead.createCard(ctx.store.taskGoals.get(goalId)!, { title: 'Demo card', prompt: 'work' })
        expect(card.ok).toBe(true)
        if (!card.ok) return
        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', {
            ...pull(12),
            url: 'https://github.com/o/r/pull/12'
        })
        expect((await ctx.lead.mergeCard(ctx.store.taskGoals.get(goalId)!, card.value.taskId, 'lead')).ok).toBe(true)
        expect((await ctx.lead.mergeCard(ctx.store.taskGoals.get(goalId)!, card.value.taskId, 'lead')).ok).toBe(true)
        expect(notices.filter((n) => n.kind === 'merge_ask')).toHaveLength(1)

        ctx.store.tasks.setPullRequest(card.value.taskId, 'default', {
            ...pull(12),
            url: 'https://github.com/o/r/pull/12',
            state: 'merged',
            mergeCommitSha: 'b'.repeat(40)
        })
        expect((await ctx.lead.deploy(ctx.store.taskGoals.get(goalId)!, 'run-deploy-1', 'lead')).ok).toBe(true)
        expect(notices.filter((n) => n.kind === 'deploy_ask')).toHaveLength(1)

        // 6. Mark ready -> review.
        expect(ctx.lead.markReady(ctx.store.taskGoals.get(goalId)!, '全部验证通过').ok).toBe(true)
        expect(notices.at(-1)).toMatchObject({ kind: 'review', urgent: false })

        // 7. Lead disconnected -> lead_disconnected (urgent).
        failDeliver = true
        ctx.store.taskGoals.enqueueEvent(goalId, 'card changed')
        expect(await ctx.lead.flush(goalId)).toBe('failed')
        expect(notices.at(-1)).toMatchObject({ kind: 'lead_disconnected', key: 'disconnected', urgent: true })

        // 8. Daily wake limit -> paused (urgent).
        failDeliver = false
        db(ctx.store).prepare('UPDATE task_goals SET wake_day = ?, wakes = ? WHERE id = ?')
            .run(goalWakeDay(Date.now()), TASK_GOAL_DAILY_WAKES, goalId)
        expect(await ctx.lead.flush(goalId)).toBe('held')
        expect(notices.at(-1)).toMatchObject({ kind: 'paused', urgent: true })
        expect(notices.at(-1)?.goal.status).toBe('paused')
        ctx.lead.stop()
    })

    it('elastically expands goal running card limit with online capacity while preserving floor=3 and ceiling=12', async () => {
        expect(TASK_GOAL_MAX_RUNNING).toBe(3)
        expect(TASK_GOAL_ELASTIC_MAX_RUNNING).toBe(12)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 0 })).toBe(3)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 4, totalAvailableSlots: 4 })).toBe(4)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 12, totalAvailableSlots: 12 })).toBe(12)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 24, totalAvailableSlots: 24 })).toBe(12)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 12, totalAvailableSlots: 5, goalRunningCards: 2 })).toBe(7)
        expect(computeGoalMaxRunningCards({ totalOnlineCapacity: 12, totalAvailableSlots: 12, cardBudget: 6 })).toBe(6)

        const queuedTaskIds = new Set<string>()
        let dynamicCap = 5
        let queueAfterIndex = 3
        let createdCardCount = 0
        const ctx = setup({
            resolveMaxRunningCards: () => dynamicCap,
            isTaskQueued: (taskId) => queuedTaskIds.has(taskId),
            startTask: async (taskId) => {
                const task = ctx.store.tasks.get(taskId)!
                if (ctx.store.taskGoals.getByLeadTask(taskId) !== null) {
                    const sessionId = 's-lead'
                    ctx.store.sessions.getOrCreateSession(sessionId, { path: '/workspace/repo', host: 'box' }, null, 'default', undefined, undefined, undefined, sessionId)
                    const run = ctx.store.tasks.startRun({ taskId, namespace: 'default', origin: 'user', sessionId })
                    return { outcome: 'started', task: run.outcome === 'started' ? run.task : task, runId: 'r-lead', sessionId }
                }
                createdCardCount += 1
                if (createdCardCount > queueAfterIndex) {
                    queuedTaskIds.add(taskId)
                    return {
                        outcome: 'queued',
                        task,
                        position: createdCardCount - queueAfterIndex,
                        queuedAt: Date.now(),
                        reason: 'capacity_full',
                        message: 'queued'
                    }
                }
                const sessionId = `s-card-${createdCardCount}`
                ctx.store.sessions.getOrCreateSession(sessionId, { path: '/workspace/repo', host: 'box' }, null, 'default', undefined, undefined, undefined, sessionId)
                const run = ctx.store.tasks.startRun({ taskId, namespace: 'default', origin: 'user', sessionId })
                return { outcome: 'started', task: run.outcome === 'started' ? run.task : task, runId: `r-${createdCardCount}`, sessionId }
            }
        })

        let goal = await confirmedGoal(ctx)
        expect(ctx.lead.context(goal)).toContain('(at most 5)')

        // Open 5 cards (3 immediately running + 2 queued): all succeed under dynamic cap 5.
        for (let i = 1; i <= 5; i += 1) {
            const card = await ctx.lead.createCard(goal, { title: `Elastic card ${i}`, prompt: 'work' })
            expect(card.ok).toBe(true)
            if (card.ok && i > 3) {
                expect(card.value.queued).toBe(true)
                expect(card.value.sessionId).toBeNull()
            }
            goal = ctx.store.taskGoals.get(goal.id)!
        }

        expect(ctx.lead.context(goal)).toContain('3 running, 2 queued (at most 5)')

        // 6th card is blocked by dynamic cap 5.
        const blocked = await ctx.lead.createCard(goal, { title: 'Card 6 blocked', prompt: 'work' })
        expect(blocked.ok).toBe(false)
        if (!blocked.ok) {
            expect(blocked.status).toBe(409)
            expect(blocked.error).toContain('(5)')
        }

        // Expanding capacity to 6 immediately allows the 6th card.
        dynamicCap = 6
        queueAfterIndex = 10
        const sixth = await ctx.lead.createCard(goal, { title: 'Card 6 allowed', prompt: 'work' })
        expect(sixth.ok).toBe(true)
        ctx.lead.stop()
    })

    it('transitions a review goal back to active when confirming a pending brief rewrite so the lead can open new cards', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        expect(ctx.lead.markReady(goal, 'wave 1 done').ok).toBe(true)

        const inReview = ctx.store.taskGoals.get(goal.id)!
        expect(inReview.status).toBe('review')
        const blocked = await ctx.lead.createCard(inReview, { title: 'Wave 2 card', prompt: 'work' })
        expect(blocked.ok).toBe(false)
        if (!blocked.ok) {
            expect(blocked.status).toBe(409)
            expect(blocked.error).toContain('review')
        }

        const rewritten = ctx.lead.writeBrief(inReview, {
            goal: 'Usage on console + wave 2 export',
            accept: '1. visible\n2. export works',
            dont: 'usage reader'
        })
        expect(rewritten.ok && rewritten.value.state).toBe('pending')

        const confirmed = ctx.lead.confirmBrief(ctx.store.taskGoals.get(goal.id)!, undefined)
        expect(confirmed.ok).toBe(true)
        if (!confirmed.ok) return
        expect(confirmed.value.status).toBe('active')
        expect(confirmed.value.pendingBrief).toBeNull()
        expect(confirmed.value.brief?.goal).toBe('Usage on console + wave 2 export')

        expect(await ctx.lead.flush(goal.id)).toBe('sent')
        expect(ctx.sent).toHaveLength(1)
        expect(ctx.sent[0].text).toContain('status: active')
        expect(ctx.sent[0].text).toContain('已回到进行中')

        const card = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Wave 2 card', prompt: 'work' })
        expect(card.ok).toBe(true)
        ctx.lead.stop()
    })

    it('transitions a review goal back to active when adding card budget while keeping paused goals paused', async () => {
        const ctx = setup()
        const goal = await confirmedGoal(ctx)
        expect(ctx.lead.markReady(goal, 'wave 1 done').ok).toBe(true)

        const boosted = ctx.lead.addBudget(ctx.store.taskGoals.get(goal.id)!, 12)
        expect(boosted.ok).toBe(true)
        if (!boosted.ok) return
        expect(boosted.value.status).toBe('active')
        expect(boosted.value.cardBudget).toBe(24)

        expect(await ctx.lead.flush(goal.id)).toBe('sent')
        expect(ctx.sent).toHaveLength(1)
        expect(ctx.sent[0].text).toContain('status: active')
        expect(ctx.sent[0].text).toContain('负责人多给了 12 张卡')
        expect(ctx.sent[0].text).toContain('已回到进行中')

        const card = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Extra budget card', prompt: 'work' })
        expect(card.ok).toBe(true)

        // Adding budget while paused keeps the goal paused.
        expect(ctx.lead.pause(ctx.store.taskGoals.get(goal.id)!).ok).toBe(true)
        const pausedBoost = ctx.lead.addBudget(ctx.store.taskGoals.get(goal.id)!, 12)
        expect(pausedBoost.ok).toBe(true)
        if (pausedBoost.ok) {
            expect(pausedBoost.value.status).toBe('paused')
            expect(pausedBoost.value.cardBudget).toBe(36)
        }
        ctx.lead.stop()
    })

    it('resumes a review goal directly to active, resets wakes, clears failures, and notifies the lead', async () => {
        let failDeliver = false
        const ctx = setup({
            sendMessage: async (sessionId, text) => {
                if (failDeliver) throw new Error('offline')
                ctx.sent.push({ sessionId, text })
            }
        })
        const goal = await confirmedGoal(ctx)
        expect(ctx.lead.markReady(goal, 'wave 1 done').ok).toBe(true)

        // Simulate a prior delivery failure and exhausted daily wake counter while in review.
        failDeliver = true
        ctx.store.taskGoals.enqueueEvent(goal.id, 'stale event')
        expect(await ctx.lead.flush(goal.id)).toBe('failed')
        failDeliver = false
        db(ctx.store).prepare('UPDATE task_goals SET wake_day = ?, wakes = ? WHERE id = ?')
            .run(goalWakeDay(Date.now()), TASK_GOAL_DAILY_WAKES, goal.id)

        const resumed = ctx.lead.resume(ctx.store.taskGoals.get(goal.id)!)
        expect(resumed.ok).toBe(true)
        if (!resumed.ok) return
        expect(resumed.value.status).toBe('active')
        expect(resumed.value.wakesToday).toBe(0)

        expect(await ctx.lead.flush(goal.id)).toBe('sent')
        expect(ctx.sent).toHaveLength(1)
        expect(ctx.sent[0].text).toContain('status: active')
        expect(ctx.sent[0].text).toContain('负责人要求继续推进目标，已回到进行中，可以继续开卡。')

        const card = await ctx.lead.createCard(ctx.store.taskGoals.get(goal.id)!, { title: 'Resumed wave card', prompt: 'work' })
        expect(card.ok).toBe(true)

        // Resuming an already-active goal still rejects with 409.
        const redundant = ctx.lead.resume(ctx.store.taskGoals.get(goal.id)!)
        expect(redundant.ok).toBe(false)
        if (!redundant.ok) expect(redundant.status).toBe(409)
        ctx.lead.stop()
    })
})
