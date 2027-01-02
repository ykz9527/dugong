import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { Machine } from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import { GoalLead } from '../../sync/goalLead'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createTaskGoalRoutes } from './taskGoals'

const GIB = 1024 ** 3

function makeMachine(id: string, diskFreeGb = 300): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: { host: id, platform: 'linux', happyCliVersion: '1.0.0', displayName: id },
        metadataVersion: 1,
        runnerState: { status: 'running' },
        runnerStateVersion: 1,
        health: {
            collectedAt: 1,
            diskFreeBytes: diskFreeGb * GIB,
            diskTotalBytes: 600 * GIB,
            diskMinFreeBytes: 10 * GIB
        }
    }
}

describe('POST /api/goals auto machine selection', () => {
    let store: Store
    let lead: GoalLead
    let app: Hono<WebAppEnv>
    let onlineMachines: Machine[]
    let existsByMachine: Record<string, Record<string, boolean>>
    let userId: string

    beforeEach(() => {
        store = new Store(':memory:')
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/srv'] })
        userId = alice.id
        onlineMachines = [makeMachine('m1'), makeMachine('m2')]
        existsByMachine = {
            m1: { '/srv/repo': false },
            m2: { '/srv/repo': true }
        }
        const pilot = createPilot(store.workspaceUsers, ['alice'])
        lead = new GoalLead({
            store,
            isPilotUser: () => true,
            startTask: async (taskId) => ({
                outcome: 'started',
                task: store.tasks.get(taskId)!,
                runId: 'r1',
                sessionId: 's1'
            }),
            continueTask: async () => ({ outcome: 'task-not-found' }),
            cancelTask: async () => ({ outcome: 'task-not-found' }),
            getSession: () => null,
            sendMessage: async () => {},
            answerRequest: async () => {},
            mergePull: async () => ({ ok: false, error: 'n/a' }),
            getDeployer: () => null,
            notify: () => {},
            publishGoal: () => {},
            publishTask: () => {}
        })
        const engine = {
            getMachine: (id: string) => onlineMachines.find((machine) => machine.id === id),
            getOnlineMachinesByNamespace: () => onlineMachines,
            checkPathsExist: async (machineId: string, paths: string[]) =>
                Object.fromEntries(paths.map((path) => [path, existsByMachine[machineId]?.[path] ?? false]))
        } as unknown as SyncEngine

        app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            c.set('userId', 1)
            await next()
        })
        app.route('/api', createTaskGoalRoutes({
            store,
            pilot,
            getSyncEngine: () => engine,
            getGoalLead: () => lead
        }))
    })

    afterEach(() => {
        lead.stop()
        store.close()
    })

    it('auto-selects the best online machine when machineId is omitted or empty', async () => {
        const omittedRes = await app.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: userId,
                text: 'Deliver Q4 milestone',
                workdir: '/srv/repo',
                spawn: { flavor: 'claude' }
            })
        })
        expect(omittedRes.status).toBe(201)
        const omittedBody = await omittedRes.json() as { goal: { machineId: string } }
        expect(omittedBody.goal.machineId).toBe('m2')

        const emptyRes = await app.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: userId,
                text: 'Deliver Q4 follow-up',
                machineId: '',
                workdir: '/srv/repo',
                spawn: { flavor: 'agy', model: 'gemini-4-neon-xhigh' }
            })
        })
        expect(emptyRes.status).toBe(201)
        const emptyBody = await emptyRes.json() as { goal: { machineId: string } }
        expect(emptyBody.goal.machineId).toBe('m2')
    })

    it('returns a clear 400 error when no online machine is available', async () => {
        onlineMachines = []
        const res = await app.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: userId,
                text: 'Deliver Q4 milestone',
                workdir: '/srv/repo',
                spawn: { flavor: 'claude' }
            })
        })
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({
            error: 'No online machine available to start this goal',
            code: 'no_online_machine'
        })
    })

    it('allows non-pilot members to create and list own goals while enforcing member and workdir isolation', async () => {
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'bob', paths: ['/workspace/demo-app'] })
        const lead = new GoalLead({
            store,
            isPilotUser: () => true,
            startTask: async (taskId) => ({
                outcome: 'started',
                task: store.tasks.get(taskId)!,
                runId: 'r-bob',
                sessionId: 's-bob'
            }),
            continueTask: async () => ({ outcome: 'task-not-found' }),
            cancelTask: async () => ({ outcome: 'task-not-found' }),
            getSession: () => null,
            sendMessage: async () => {},
            answerRequest: async () => {},
            mergePull: async () => ({ ok: false, error: 'n/a' }),
            getDeployer: () => null,
            notify: () => {},
            publishGoal: () => {},
            publishTask: () => {}
        })
        const engine = {
            getMachine: (id: string) => onlineMachines.find((machine) => machine.id === id),
            getOnlineMachinesByNamespace: () => onlineMachines,
            checkPathsExist: async () => ({ '/workspace/demo-app': true })
        } as unknown as SyncEngine

        const memberApp = new Hono<WebAppEnv>()
        memberApp.use('*', async (c, next) => {
            c.set('namespace', 'default')
            c.set('userId', 2)
            c.set('authUser', {
                id: bob.id,
                username: 'bob',
                name: 'bob',
                role: 'member',
                pilot: false,
                namespace: 'default',
                workspaceUserId: bob.id,
                mustChangePassword: false
            })
            await next()
        })
        memberApp.route('/api', createTaskGoalRoutes({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            getSyncEngine: () => engine,
            getGoalLead: () => lead
        }))

        const createOwn = await memberApp.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: bob.id,
                text: 'Ship demo feature',
                workdir: '/workspace/demo-app',
                spawn: { flavor: 'claude' }
            })
        })
        expect(createOwn.status).toBe(201)

        const listOwn = await memberApp.request(`/api/goals?workspaceUser=${bob.id}`)
        expect(listOwn.status).toBe(200)
        expect(((await listOwn.json()) as { goals: unknown[] }).goals).toHaveLength(1)

        // Cannot list another user's goals (403)
        expect((await memberApp.request(`/api/goals?workspaceUser=${userId}`)).status).toBe(403)

        // Cannot create a goal outside assigned workspace paths (403)
        const outsideRes = await memberApp.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: bob.id,
                text: 'Sneaky goal',
                workdir: '/srv/secret',
                spawn: { flavor: 'claude' }
            })
        })
        expect(outsideRes.status).toBe(403)
    })

    it('transitions a review goal back to active via /resume, /confirm, and /budget routes', async () => {
        const createdRes = await app.request('/api/goals', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: userId,
                text: 'Ship wave 1',
                workdir: '/srv/repo',
                spawn: { flavor: 'claude' }
            })
        })
        expect(createdRes.status).toBe(201)
        const { goal } = await createdRes.json() as { goal: { id: string } }

        // Move goal through aligning -> active -> review
        store.taskGoals.setBrief(goal.id, { goal: 'Wave 1', accept: '1. pass', dont: 'nothing' })
        store.taskGoals.confirmBrief(goal.id, 2)
        store.taskGoals.transition(goal.id, ['aligning'], 'active')
        store.taskGoals.transition(goal.id, ['active'], 'review')

        // 1. /resume transitions review -> active directly
        const resumeRes = await app.request(`/api/goals/${goal.id}/resume`, { method: 'POST' })
        expect(resumeRes.status).toBe(200)
        expect(((await resumeRes.json()) as { goal: { status: string } }).goal.status).toBe('active')

        // 2. /confirm on pendingBrief transitions review -> active
        store.taskGoals.transition(goal.id, ['active'], 'review')
        store.taskGoals.setPendingBrief(goal.id, { goal: 'Wave 2', accept: '1. pass', dont: 'nothing' })
        const confirmRes = await app.request(`/api/goals/${goal.id}/confirm`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(confirmRes.status).toBe(200)
        expect(((await confirmRes.json()) as { goal: { status: string } }).goal.status).toBe('active')

        // 3. /budget transitions review -> active
        store.taskGoals.transition(goal.id, ['active'], 'review')
        const budgetRes = await app.request(`/api/goals/${goal.id}/budget`, { method: 'POST' })
        expect(budgetRes.status).toBe(200)
        expect(((await budgetRes.json()) as { goal: { status: string; cardBudget: number } }).goal).toMatchObject({
            status: 'active',
            cardBudget: 24
        })
    })
})
