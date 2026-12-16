import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createPilot, readPilotUsers } from './pilot'
import { Store } from './store'
import type { WebAppEnv } from './web/middleware/auth'
import { createWorkspaceUserRoutes } from './web/routes/workspaceUsers'

function setup(entries: string[]) {
    const store = new Store(':memory:')
    const kai = store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
    const ming = store.workspaceUsers.create({ namespace: 'default', name: 'Ming', paths: ['/home/ming'] })
    const otherKai = store.workspaceUsers.create({ namespace: 'team', name: 'Kai', paths: ['/home/kai'] })
    return { store, kai, ming, otherKai, pilot: createPilot(store.workspaceUsers, entries) }
}

const task = (namespace: string, workdir: string, worktreePath: string | null = null) => ({ namespace, workdir, worktreePath })

describe('dugong 2.0 pilot scope', () => {
    it('is off for everyone when DUGONG_PILOT_USERS is unset or blank', () => {
        expect(readPilotUsers({})).toEqual([])
        expect(readPilotUsers({ DUGONG_PILOT_USERS: ' , ' })).toEqual([])

        const { pilot, kai } = setup(readPilotUsers({}))
        expect(pilot.enabled).toBe(false)
        expect(pilot.includesUser(kai)).toBe(false)
        expect(pilot.includesTask(task('default', '/home/kai/repo'))).toBe(false)
    })

    it('takes ids or names, in the owner namespace only', () => {
        const byName = setup(readPilotUsers({ DUGONG_PILOT_USERS: 'Kai' }))
        expect(byName.pilot.includesUser(byName.kai)).toBe(true)
        expect(byName.pilot.includesUser(byName.ming)).toBe(false)
        expect(byName.pilot.includesUser(byName.otherKai)).toBe(false)

        const byId = setup([])
        const pilot = createPilot(byId.store.workspaceUsers, [byId.ming.id])
        expect(pilot.includesUser(byId.ming)).toBe(true)
        expect(pilot.includesUser(byId.kai)).toBe(false)
    })

    it('includes only cards under a pilot user\'s roots, worktree checkouts too', () => {
        const { pilot } = setup(['Kai'])
        expect(pilot.includesTask(task('default', '/home/kai/repo'))).toBe(true)
        expect(pilot.includesTask(task('default', '/srv/repo', '/home/kai/repo-worktrees/0902'))).toBe(true)
        expect(pilot.includesTask(task('default', '/home/ming/repo'))).toBe(false)
        expect(pilot.includesTask(task('team', '/home/kai/repo'))).toBe(false)
    })

    it('marks pilot users in the workspace user list and leaves the rest as before', async () => {
        const { store, pilot } = setup(['Kai'])
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createWorkspaceUserRoutes(store, pilot))

        const response = await app.request('/api/workspace-users')
        const body = await response.json() as { workspaceUsers: Array<{ name: string; pilot: boolean }> }
        expect(body.workspaceUsers.map((user) => [user.name, user.pilot])).toEqual([['Kai', true], ['Ming', false]])
    })
})
