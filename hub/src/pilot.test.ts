import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createPilot, readPilotUsers } from './pilot'
import { Store } from './store'
import type { WebAppEnv } from './web/middleware/auth'
import { createWorkspaceUserRoutes } from './web/routes/workspaceUsers'

function setup(entries: string[] = [], isActiveFromDb?: (userId: string) => boolean | null) {
    const store = new Store(':memory:')
    const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/workspace/kai'] })
    const ming = store.workspaceUsers.create({ namespace: 'default', name: 'Ming', paths: ['/workspace/ming'] })
    const otherKai = store.workspaceUsers.create({ namespace: 'team', name: 'Kai', paths: ['/workspace/kai'] })
    return { store, kai, ming, otherKai, pilot: createPilot(store.workspaceUsers, entries, isActiveFromDb) }
}

const task = (namespace: string, workdir: string, worktreePath: string | null = null) => ({ namespace, workdir, worktreePath })

describe('dugong 2.0 default-on eligibility policy', () => {
    it('enables automation for all active workspace users even when DUGONG_PILOT_USERS is unset or blank', () => {
        expect(readPilotUsers({})).toEqual([])
        expect(readPilotUsers({ DUGONG_PILOT_USERS: ' , ' })).toEqual([])

        const { pilot, kai, ming, otherKai } = setup(readPilotUsers({}))
        expect(pilot.enabled).toBe(true)
        expect(pilot.includesUser(kai)).toBe(true)
        expect(pilot.includesUser(ming)).toBe(true)
        expect(pilot.includesUser(otherKai)).toBe(true)
        expect(pilot.includesTask(task('default', '/workspace/kai/repo'))).toBe(true)
        expect(pilot.includesTask(task('default', '/workspace/ming/repo'))).toBe(true)
        expect(pilot.includesTask(task('team', '/workspace/kai/repo'))).toBe(true)
    })

    it('blocks banned accounts and tasks owned exclusively by banned accounts while allowing active accounts', () => {
        let bannedId = ''
        const { pilot, kai, ming } = setup([], (userId) => userId !== bannedId)
        bannedId = ming.id

        expect(pilot.includesUser(kai)).toBe(true)
        expect(pilot.includesUser(ming)).toBe(false)

        expect(pilot.includesTask(task('default', '/workspace/kai/repo'))).toBe(true)
        expect(pilot.includesTask(task('default', '/workspace/shared', '/workspace/kai/repo-worktrees/0902'))).toBe(true)
        expect(pilot.includesTask(task('default', '/workspace/ming/repo'))).toBe(false)
        // Unclaimed workdir (e.g. freshly bootstrapped admin) stays enabled
        expect(pilot.includesTask(task('default', '/workspace/demo-app'))).toBe(true)
    })

    it('marks active workspace users as enabled in the workspace user list for client compatibility', async () => {
        const { store, pilot } = setup([])
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createWorkspaceUserRoutes(store, pilot))

        const response = await app.request('/api/workspace-users')
        const body = await response.json() as { workspaceUsers: Array<{ name: string; pilot: boolean }> }
        expect(body.workspaceUsers.map((user) => [user.name, user.pilot])).toEqual([['Kai', true], ['Ming', true]])
    })
})
