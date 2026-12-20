import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createConfiguration } from '../configuration'
import { Store } from '../store'
import type { Session, SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from '../web/middleware/auth'
import { createCliSkillRoutes } from '../web/routes/cliSkills'
import { createSessionsRoutes } from '../web/routes/sessions'
import { createSkillRepoRoutes } from '../web/routes/skillRepos'
import { SkillRepoService, normalizePullUrlRepoSlug, scanCheckoutForSkills } from './skillRepoService'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test User',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test User',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
    }).trim()
}

function initSkillGitRepo(files: Record<string, string>): string {
    const repoDir = makeTempDir('dugong-skill-src-')
    git(repoDir, ['init', '-b', 'main'])
    for (const [relPath, content] of Object.entries(files)) {
        const full = join(repoDir, relPath)
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, content, 'utf-8')
    }
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'init skills'])
    return repoDir
}

function createAuthedApiApp(store: Store, skillRepoService: SkillRepoService, engine: SyncEngine): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createSkillRepoRoutes({ store, skillRepoService }))
    app.route('/api', createSessionsRoutes(() => engine, store, () => null, () => skillRepoService))
    return app
}

describe('SkillRepoService + team/personal isolation (F9)', () => {
    it('syncs team and personal git repos, isolates users strictly, enforces Personal > Team > Local priority, and picks up new commits', async () => {
        const dataDir = makeTempDir('dugong-skill-data-')
        const store = new Store(':memory:')
        const service = new SkillRepoService(store, dataDir, { syncIntervalMs: 0 })

        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/work/alice'] })
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'bob', paths: ['/work/bob'] })

        const teamGitDir = initSkillGitRepo({
            'skills/tdd/SKILL.md': '---\nname: tdd\ndescription: Team TDD workflow\n---\nTeam TDD body',
            'skills/deploy-check/SKILL.md': '---\nname: deploy-check\ndescription: Team deploy check\n---\nTeam deploy body'
        })
        const aliceGitDir = initSkillGitRepo({
            'skills/tdd/SKILL.md': '---\nname: tdd\ndescription: Alice personal TDD\n---\nAlice custom TDD body',
            'skills/alice-secret/SKILL.md': '---\nname: alice-secret\ndescription: Alice private skill\n---\nOnly for Alice'
        })
        const bobGitDir = initSkillGitRepo({
            '.agents/skills/bob-only/SKILL.md': '---\nname: bob-only\ndescription: Bob private skill\n---\nOnly for Bob'
        })

        const sessions = new Map<string, Session>([
            ['s-alice', { id: 's-alice', namespace: 'default', metadata: { path: '/work/alice/app', flavor: 'codex' } } as unknown as Session],
            ['s-bob', { id: 's-bob', namespace: 'default', metadata: { path: '/work/bob/app', flavor: 'codex' } } as unknown as Session],
            ['s-unowned', { id: 's-unowned', namespace: 'default', metadata: { path: '/other/repo', flavor: 'codex' } } as unknown as Session]
        ])

        const engine = {
            getSession: (id: string) => sessions.get(id) ?? null,
            getSessionByNamespace: (id: string) => sessions.get(id) ?? null,
            resolveSessionAccess: (id: string) => {
                const session = sessions.get(id)
                return session ? { ok: true as const, sessionId: id, session } : { ok: false as const, reason: 'not-found' as const }
            },
            listSkills: async (sessionId: string) => {
                if (sessionId === 's-alice') {
                    return {
                        success: true,
                        skills: [
                            { name: 'deploy-check', description: 'Local project override' },
                            { name: 'local-only', description: 'Project skill' }
                        ]
                    }
                }
                if (sessionId === 's-unowned') {
                    // Simulate offline / wedged CLI RPC — hub should still return team skills!
                    return { success: false, error: 'Session offline' }
                }
                return { success: true, skills: [] }
            }
        } as unknown as SyncEngine

        const apiApp = createAuthedApiApp(store, service, engine)

        // 1. Register team repo + Alice personal repo + Bob personal repo via HTTP API.
        const teamRes = await apiApp.request('/api/skill-repos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'team', name: 'team-pack', repoUrl: teamGitDir, branch: 'main' })
        })
        expect(teamRes.status).toBe(201)
        const teamBody = await teamRes.json() as { repo: { id: string; skillCount: number; lastCommitSha: string | null }; skills: Array<{ name: string }> }
        expect(teamBody.repo.skillCount).toBe(2)
        expect(teamBody.repo.lastCommitSha).toBeTruthy()
        expect(teamBody.skills.map((s) => s.name)).toEqual(['deploy-check', 'tdd'])

        const aliceRes = await apiApp.request('/api/skill-repos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'user', workspaceUserId: alice.id, name: 'alice-pack', repoUrl: aliceGitDir, branch: 'main' })
        })
        expect(aliceRes.status).toBe(201)

        const bobRes = await apiApp.request('/api/skill-repos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'user', workspaceUserId: bob.id, name: 'bob-pack', repoUrl: bobGitDir, branch: 'main' })
        })
        expect(bobRes.status).toBe(201)

        // 2. Strict per-user isolation on GET /api/skill-repos.
        const aliceList = await (await apiApp.request(`/api/skill-repos?workspaceUser=${alice.id}`)).json() as {
            repos: Array<{ name: string }>
            skills: Array<{ name: string; source: string; description?: string }>
        }
        expect(aliceList.repos.map((r) => r.name)).toEqual(['alice-pack', 'team-pack'])
        expect(aliceList.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
            'alice-secret:personal',
            'deploy-check:team',
            'tdd:personal'
        ])

        const bobList = await (await apiApp.request(`/api/skill-repos?workspaceUser=${bob.id}`)).json() as {
            repos: Array<{ name: string }>
            skills: Array<{ name: string; source: string }>
        }
        expect(bobList.repos.map((r) => r.name)).toEqual(['bob-pack', 'team-pack'])
        expect(bobList.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
            'bob-only:personal',
            'deploy-check:team',
            'tdd:team'
        ])

        // No workspaceUser param -> team repos ONLY (zero personal leaks).
        const teamOnlyList = await (await apiApp.request('/api/skill-repos')).json() as {
            repos: Array<{ name: string }>
            skills: Array<{ name: string; source: string }>
        }
        expect(teamOnlyList.repos.map((r) => r.name)).toEqual(['team-pack'])
        expect(teamOnlyList.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
            'deploy-check:team',
            'tdd:team'
        ])

        // 3. Session $ autocomplete merge: Project/Local > Personal > Team.
        const aliceSessionSkills = await (await apiApp.request('/api/sessions/s-alice/skills')).json() as {
            success: boolean
            skills: Array<{ name: string; source?: string; description?: string }>
        }
        expect(aliceSessionSkills.success).toBe(true)
        expect(aliceSessionSkills.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
            'alice-secret:personal',
            'deploy-check:local',
            'local-only:local',
            'tdd:personal'
        ])

        // Even if someone passes ?workspaceUser=bob while inspecting Alice's session, Bob's personal skills never leak in.
        const crossUserAttempt = await (await apiApp.request(`/api/sessions/s-alice/skills?workspaceUser=${bob.id}`)).json() as {
            skills: Array<{ name: string }>
        }
        expect(crossUserAttempt.skills.some((s) => s.name === 'bob-only')).toBe(false)

        // Unowned offline session gracefully returns team skills instead of failing.
        const offlineSessionSkills = await (await apiApp.request('/api/sessions/s-unowned/skills')).json() as {
            success: boolean
            skills: Array<{ name: string; source?: string }>
        }
        expect(offlineSessionSkills.success).toBe(true)
        expect(offlineSessionSkills.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
            'deploy-check:team',
            'tdd:team'
        ])

        // 4. CLI /cli/skills/resolve respects strict session ownership (Personal > Team, zero cross-user leaks).
        const cliApp = new Hono()
        cliApp.route('/cli', createCliSkillRoutes({ store, getSyncEngine: () => engine, skillRepoService: service }))
        const cliToken = (await createConfiguration()).cliApiToken
        const cliHeaders = { authorization: `Bearer ${cliToken}`, 'content-type': 'application/json' }

        const aliceTdd = await (await cliApp.request('/cli/skills/resolve', {
            method: 'POST',
            headers: cliHeaders,
            body: JSON.stringify({ sessionId: 's-alice', name: 'tdd' })
        })).json() as { skill: { source: string; body: string } | null }
        expect(aliceTdd.skill?.source).toBe('personal')
        expect(aliceTdd.skill?.body).toBe('Alice custom TDD body')

        const bobTdd = await (await cliApp.request('/cli/skills/resolve', {
            method: 'POST',
            headers: cliHeaders,
            body: JSON.stringify({ sessionId: 's-bob', name: 'tdd' })
        })).json() as { skill: { source: string; body: string } | null }
        expect(bobTdd.skill?.source).toBe('team')
        expect(bobTdd.skill?.body).toBe('Team TDD body')

        const bobCannotReadAlice = await (await cliApp.request('/cli/skills/resolve', {
            method: 'POST',
            headers: cliHeaders,
            body: JSON.stringify({ sessionId: 's-bob', name: 'alice-secret' })
        })).json() as { skill: unknown }
        expect(bobCannotReadAlice.skill).toBeNull()

        // 5. Commit a new skill upstream and hit POST /api/skill-repos/:id/sync.
        mkdirSync(join(teamGitDir, 'skills', 'new-skill'), { recursive: true })
        writeFileSync(
            join(teamGitDir, 'skills', 'new-skill', 'SKILL.md'),
            '---\nname: new-skill\ndescription: Added later\n---\nFresh body',
            'utf-8'
        )
        git(teamGitDir, ['add', '.'])
        git(teamGitDir, ['commit', '-m', 'add new-skill'])

        const syncRes = await apiApp.request(`/api/skill-repos/${teamBody.repo.id}/sync`, { method: 'POST' })
        expect(syncRes.status).toBe(200)
        const syncBody = await syncRes.json() as { repo: { skillCount: number; lastCommitSha: string | null }; skills: Array<{ name: string }> }
        expect(syncBody.repo.skillCount).toBe(3)
        expect(syncBody.repo.lastCommitSha).not.toBe(teamBody.repo.lastCommitSha)
        expect(syncBody.skills.map((s) => s.name)).toContain('new-skill')

        // 6. Disabling a repo removes its skills; deleting removes DB row & checkout.
        const disableRes = await apiApp.request(`/api/skill-repos/${teamBody.repo.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false })
        })
        expect(disableRes.status).toBe(200)
        expect((await service.listSkillsForScope('default', [])).length).toBe(0)

        const deleteRes = await apiApp.request(`/api/skill-repos/${teamBody.repo.id}`, { method: 'DELETE' })
        expect(deleteRes.status).toBe(200)
        expect(store.skillRepos.get(teamBody.repo.id, 'default')).toBeNull()

        store.close()
    })

    it('rejects symlinks escaping the skill repository root', async () => {
        const dataDir = makeTempDir('dugong-skill-sym-data-')
        const outsideDir = makeTempDir('dugong-skill-outside-')
        writeFileSync(join(outsideDir, 'SKILL.md'), '---\nname: escaped\n---\nsecret', 'utf-8')

        const repoDir = initSkillGitRepo({
            'skills/safe/SKILL.md': '---\nname: safe\n---\nSafe body'
        })
        symlinkSync(outsideDir, join(repoDir, 'skills', 'escaped'))
        git(repoDir, ['add', '.'])
        git(repoDir, ['commit', '-m', 'add escaping symlink'])

        const store = new Store(':memory:')
        const service = new SkillRepoService(store, dataDir, { syncIntervalMs: 0 })
        const repo = store.skillRepos.create({
            namespace: 'default',
            scope: 'team',
            workspaceUserId: null,
            name: 'sym-test',
            repoUrl: repoDir,
            branch: 'main'
        })

        const outcome = await service.syncRepo(repo)
        expect(outcome.ok).toBe(true)
        expect(outcome.skills.map((s) => s.name)).toEqual(['safe'])
        expect(await service.resolveSkillForScope('default', [], 'escaped')).toBeNull()
        store.close()
    })

    it('auto-derives repo name and detects remote default branch (e.g. master) when omitted', async () => {
        const dataDir = makeTempDir('dugong-skill-autobranch-data-')
        const masterGitDir = makeTempDir('dugong-skill-master-repo-')
        git(masterGitDir, ['init', '-b', 'master'])
        git(masterGitDir, ['config', 'user.email', 'test@example.local'])
        git(masterGitDir, ['config', 'user.name', 'Test'])
        mkdirSync(join(masterGitDir, 'skills', 'deploy'), { recursive: true })
        writeFileSync(
            join(masterGitDir, 'skills', 'deploy', 'SKILL.md'),
            '---\nname: deploy\ndescription: Master branch skill\n---\nDeploy body',
            'utf-8'
        )
        git(masterGitDir, ['add', '.'])
        git(masterGitDir, ['commit', '-m', 'init master'])

        const store = new Store(':memory:')
        const service = new SkillRepoService(store, dataDir, { syncIntervalMs: 0 })
        const apiApp = new Hono<WebAppEnv>()
        apiApp.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        apiApp.route('/api', createSkillRepoRoutes({ store, skillRepoService: service }))

        // Submit ONLY scope + repoUrl (no name, no branch, no subdir)
        const res = await apiApp.request('/api/skill-repos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'team', repoUrl: masterGitDir })
        })
        expect(res.status).toBe(201)
        const body = await res.json() as { repo: { name: string; branch: string; skillCount: number }; skills: Array<{ name: string }> }
        expect(body.repo.name).toContain('dugong-skill-master-repo-')
        expect(body.repo.branch).toBe('master')
        expect(body.repo.skillCount).toBe(1)
        expect(body.skills.map((s) => s.name)).toEqual(['deploy'])
        store.close()
    })

    it('matches merged PR URLs to skill repos and auto-syncs updated skills', async () => {
        expect(normalizePullUrlRepoSlug('https://github.com/ykz9527/deck-toolkit/pull/12')).toBe('github.com/ykz9527/deck-toolkit')
        expect(normalizePullUrlRepoSlug('https://gitlab.example.com/org/skills/-/merge_requests/7')).toBe('gitlab.example.com/org/skills')

        const dataDir = makeTempDir('dugong-skill-autosync-data-')
        const repoDir = initSkillGitRepo({
            'skills/slide-review/SKILL.md': '---\nname: slide-review\ndescription: v1\n---\nOld body'
        })
        const store = new Store(':memory:')
        const user = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const service = new SkillRepoService(store, dataDir, { syncIntervalMs: 0 })

        // Seed repo pointing at a remote URL and verify PR-merge slug matching triggers syncRepo:
        const repo = store.skillRepos.create({
            namespace: 'default',
            scope: 'user',
            workspaceUserId: user.id,
            name: 'deck-toolkit',
            repoUrl: 'https://github.com/ykz9527/deck-toolkit.git',
            branch: 'main'
        })
        const syncedIds: string[] = []
        const originalSyncRepo = service.syncRepo.bind(service)
        service.syncRepo = async (targetRepo) => {
            syncedIds.push(targetRepo.id)
            return { repo: targetRepo, skills: [], ok: true, error: null }
        }

        const matched = await service.syncMatchingPullUrl('default', 'https://github.com/ykz9527/deck-toolkit/pull/5')
        expect(matched).toHaveLength(1)
        expect(syncedIds).toEqual([repo.id])

        const unmatched = await service.syncMatchingPullUrl('default', 'https://github.com/ykz9527/dugong/pull/70')
        expect(unmatched).toHaveLength(0)
        expect(syncedIds).toEqual([repo.id])

        // Verify scanCheckoutForSkills captures relativePath cleanly for SKILL.md refinement.
        service.syncRepo = originalSyncRepo
        const records = await scanCheckoutForSkills(repoDir, null)
        expect(records[0]?.relativePath).toBe('skills/slide-review/SKILL.md')
        store.close()
    })
})
