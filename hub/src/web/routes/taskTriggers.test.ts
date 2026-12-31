import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import {
    DiscoverWorkspaceReposResponseSchema,
    TASK_TRIGGER_DEFAULT_POLL_SEC,
    TaskTriggerListResponseSchema,
    TaskTriggerPollResponseSchema,
    type AuthUser
} from '@hapi/protocol'
import { createPilot } from '../../pilot'
import { Store } from '../../store'
import { TaskTriggerService } from '../../sync/taskTriggerService'
import type { WebAppEnv } from '../middleware/auth'
import { createTaskTriggerRoutes } from './taskTriggers'

const tempDirs: string[] = []
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

function buildHarness(namespace = 'default', options: { pilotPaths?: string[]; authUser?: AuthUser | null } = {}) {
    const store = new Store(':memory:')
    const pilotUser = store.workspaceUsers.create({ namespace, name: 'kzz', paths: options.pilotPaths ?? ['/home/kzz'] })
    const regularUser = store.workspaceUsers.create({ namespace, name: 'other', paths: ['/home/other'] })
    const pilot = createPilot(store.workspaceUsers, ['kzz'])
    const tokens = { 'github.com': 'ghp_tok' }

    const service = new TaskTriggerService({
        store,
        pilot,
        readTokens: async () => tokens,
        pickDefaultMachineId: () => 'box-1',
        startTask: async () => ({ outcome: 'task-not-found' }),
        onTaskChanged: () => {},
        listLabeledIssues: async () => ({
            outcome: 'ok',
            value: [
                {
                    number: 7,
                    title: 'Fix flaky build',
                    body: 'Happens on linux.',
                    url: 'https://github.com/ykz9527/dugong/issues/7',
                    author: 'kzz',
                    labels: ['dugong'],
                    createdAt: Date.now() - 5000,
                    updatedAt: Date.now() - 2000
                }
            ]
        }),
        log: () => {}
    })

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        if (options.authUser) {
            c.set('authUser', options.authUser)
        }
        await next()
    })
    app.route('/api', createTaskTriggerRoutes({
        store,
        pilot,
        readTokens: async () => tokens,
        getService: () => service
    }))

    return { app, store, pilotUser, regularUser }
}

describe('task trigger routes', () => {
    it('allows active default-namespace users and blocks non-default namespaces', async () => {
        const { app, regularUser } = buildHarness()
        const regularRes = await app.request(`/api/triggers?workspaceUser=${regularUser.id}`)
        expect(regularRes.status).toBe(200)

        const otherNs = buildHarness('team-b')
        const blockedNs = await otherNs.app.request(`/api/triggers?workspaceUser=${otherNs.pilotUser.id}`)
        expect(blockedNs.status).toBe(403)
    })

    it('validates workdir ownership and repo URL, then creates, polls, toggles, and deletes a trigger', async () => {
        const { app, pilotUser } = buildHarness()

        const badDir = await app.request('/api/triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_issue_label',
                repoUrl: 'ykz9527/dugong',
                workdir: '/home/other/secret'
            })
        })
        expect(badDir.status).toBe(400)

        const createRes = await app.request('/api/triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_issue_label',
                repoUrl: 'ykz9527/dugong',
                label: 'dugong',
                workdir: '/home/kzz/dugong'
            })
        })
        expect(createRes.status).toBe(201)
        const { trigger } = await createRes.json() as { trigger: { id: string; name: string; repoUrl: string } }
        expect(trigger.repoUrl).toBe('https://github.com/ykz9527/dugong')
        expect(trigger.name).toBe('ykz9527/dugong · #dugong')

        const pollRes = await app.request(`/api/triggers/${trigger.id}/poll`, { method: 'POST' })
        expect(pollRes.status).toBe(200)
        const polled = TaskTriggerPollResponseSchema.parse(await pollRes.json())
        expect(polled.createdCount).toBe(1)
        expect(polled.events[0].eventKey).toBe('issue:7')

        const listRes = await app.request(`/api/triggers?workspaceUser=${pilotUser.id}`)
        expect(listRes.status).toBe(200)
        const listed = TaskTriggerListResponseSchema.parse(await listRes.json())
        expect(listed.hasGithubToken).toBe(true)
        expect(listed.triggers).toHaveLength(1)
        expect(listed.recentEvents).toHaveLength(1)

        const patchRes = await app.request(`/api/triggers/${trigger.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false, autoStart: true })
        })
        expect(patchRes.status).toBe(200)
        const patched = await patchRes.json() as { trigger: { enabled: boolean; autoStart: boolean } }
        expect(patched.trigger).toMatchObject({ enabled: false, autoStart: true })

        const delRes = await app.request(`/api/triggers/${trigger.id}`, { method: 'DELETE' })
        expect(delRes.status).toBe(200)
    })

    it('discovers workspace repos and auto-resolves repoUrl on POST when repoUrl is omitted', async () => {
        const workspace = mkdtempSync(join(tmpdir(), 'dugong-trigger-disc-'))
        tempDirs.push(workspace)
        const repoWithRemote = join(workspace, 'dugong')
        const repoNoRemote = join(workspace, 'scratch')
        mkdirSync(join(repoWithRemote, '.git'), { recursive: true })
        writeFileSync(join(repoWithRemote, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:ykz9527/dugong.git\n', 'utf8')
        mkdirSync(join(repoNoRemote, '.git'), { recursive: true })
        writeFileSync(join(repoNoRemote, '.git', 'config'), '[core]\n\tbare = false\n', 'utf8')

        const { app, pilotUser, regularUser, store } = buildHarness('default', { pilotPaths: [workspace] })

        // Regular workspace user in default namespace can also discover own repos
        expect((await app.request(`/api/task-triggers/discover-repos?workspaceUser=${regularUser.id}`)).status).toBe(200)

        // Discovers both repos and resolves remote URL for repoWithRemote
        const discoverRes = await app.request(`/api/task-triggers/discover-repos?workspaceUser=${pilotUser.id}`)
        expect(discoverRes.status).toBe(200)
        const discovered = DiscoverWorkspaceReposResponseSchema.parse(await discoverRes.json())
        expect(discovered.repos).toEqual([
            {
                workdir: repoWithRemote,
                name: 'dugong',
                repoUrl: 'https://github.com/ykz9527/dugong',
                displaySlug: 'ykz9527/dugong',
                machineId: null
            },
            {
                workdir: repoNoRemote,
                name: 'scratch',
                repoUrl: null,
                displaySlug: null,
                machineId: null
            }
        ])

        // POST /api/task-triggers without repoUrl auto-resolves from workdir and applies default poll interval
        const autoCreateRes = await app.request('/api/task-triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_ci_failure',
                workdir: repoWithRemote
            })
        })
        expect(autoCreateRes.status).toBe(201)
        const { trigger } = await autoCreateRes.json() as {
            trigger: { repoUrl: string; repoSlug: string; pollIntervalSec: number; name: string }
        }
        expect(trigger.repoUrl).toBe('https://github.com/ykz9527/dugong')
        expect(trigger.repoSlug).toBe('ykz9527/dugong')
        expect(trigger.pollIntervalSec).toBe(TASK_TRIGGER_DEFAULT_POLL_SEC)
        expect(trigger.name).toBe('ykz9527/dugong · CI (main)')

        // POST without repoUrl for a repo with no remote returns a clear 400 error
        const unresolvedRes = await app.request('/api/triggers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                workspaceUserId: pilotUser.id,
                kind: 'github_issue_label',
                workdir: repoNoRemote
            })
        })
        expect(unresolvedRes.status).toBe(400)
        const unresolvedBody = await unresolvedRes.json() as { error: string }
        expect(unresolvedBody.error).toContain('手动填写')

        // Member isolation: a locked member cannot query another pilot user's discovered repos
        const lockedMemberHarness = buildHarness('default', {
            pilotPaths: [workspace],
            authUser: {
                id: 'auth-other',
                username: 'other',
                name: 'other',
                role: 'member',
                pilot: true,
                namespace: 'default',
                workspaceUserId: 'different-user-id',
                mustChangePassword: false
            }
        })
        const crossUserRes = await lockedMemberHarness.app.request(
            `/api/task-triggers/discover-repos?workspaceUser=${lockedMemberHarness.pilotUser.id}`
        )
        expect(crossUserRes.status).toBe(403)

        store.close()
        lockedMemberHarness.store.close()
    })
})
