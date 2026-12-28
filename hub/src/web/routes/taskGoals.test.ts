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
        const lead = new GoalLead({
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
})
