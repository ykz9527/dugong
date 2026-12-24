import { afterEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GOAL_EVENT_MARKER, TASK_GOAL_DAILY_WAKES, parseGoalLeadMessage, type TaskPullRequest } from '@hapi/protocol'
import { Store, type StoredTask } from '../store'
import { goalWakeDay } from '../store/taskGoalStore'
import { GoalLead, leadMayAnswer, type GoalLeadDeps, type GoalLeadSession } from './goalLead'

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
})
