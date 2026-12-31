import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Machine } from '@hapi/protocol'
import { countIo, expectIoAtScale, type IoCounter } from '@hapi/protocol/testing/operationCount'
import {
    discoverWorkspaceRepos,
    extractOriginUrlFromGitConfig,
    extractRepoFromPullRequestUrl,
    isLocalGitRepo,
    normalizeDiscoveredRemoteUrl,
    readLocalGitRemoteUrl,
    resolveRepoFromWorkdir,
    resolveSshHostAlias,
    shouldSkipDiscoveryDirName
} from './workspaceRepoDiscovery'

let activeIo: IoCounter | null = null
const tempDirs: string[] = []
afterEach(() => {
    if (activeIo) {
        activeIo.restore()
        activeIo = null
    }
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

function makeTempDir(prefix = 'dugong-repo-disc-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

function initFakeGitRepo(dir: string, originUrl?: string, extraConfig = ''): void {
    mkdirSync(join(dir, '.git'), { recursive: true })
    const lines = [
        '[core]',
        '\trepositoryformatversion = 0'
    ]
    if (originUrl) {
        lines.push('[remote "origin"]', `\turl = ${originUrl}`, '\tfetch = +refs/heads/*:refs/remotes/origin/*')
    }
    if (extraConfig) {
        lines.push(extraConfig)
    }
    writeFileSync(join(dir, '.git', 'config'), `${lines.join('\n')}\n`, 'utf8')
}

describe('workspaceRepoDiscovery helpers', () => {
    it('skips hidden dirs, node_modules, and *-worktrees', () => {
        expect(shouldSkipDiscoveryDirName('.git')).toBe(true)
        expect(shouldSkipDiscoveryDirName('.cache')).toBe(true)
        expect(shouldSkipDiscoveryDirName('node_modules')).toBe(true)
        expect(shouldSkipDiscoveryDirName('dugong-worktrees')).toBe(true)
        expect(shouldSkipDiscoveryDirName('dugong')).toBe(false)
        expect(shouldSkipDiscoveryDirName('worktrees-ui')).toBe(false)
    })

    it('resolves SSH config host aliases read-only without global wildcard clobbering', () => {
        const sshConfig = `
# Global defaults
Host *
    ServerAliveInterval 60

Host github-ykz
    HostName github.com
    User git

Host corp-gitlab gitlab-alt
    HostName gitlab.corp.internal
`
        expect(resolveSshHostAlias('github-ykz', sshConfig)).toBe('github.com')
        expect(resolveSshHostAlias('corp-gitlab', sshConfig)).toBe('gitlab.corp.internal')
        expect(resolveSshHostAlias('gitlab-alt', sshConfig)).toBe('gitlab.corp.internal')
        expect(resolveSshHostAlias('unknown-host', sshConfig)).toBeNull()
    })

    it('normalizes HTTPS, SSH, SCP, GitLab nested groups, Gitee, and custom SSH alias remotes', () => {
        const sshConfig = `
Host github-443
    HostName ssh.github.com
    Port 443
Host custom-gl
    HostName altssh.gitlab.com
Host ghe-alias
    HostName ghe.corp.local
`
        expect(normalizeDiscoveredRemoteUrl('git@github-443:ykz9527/docs-site.git', { sshConfigText: sshConfig })).toEqual({
            repoUrl: 'https://github.com/ykz9527/docs-site',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'docs-site',
            displaySlug: 'ykz9527/docs-site'
        })
        expect(normalizeDiscoveredRemoteUrl('https://github.com/ykz9527/dugong.git')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeDiscoveredRemoteUrl('git@github.com:ykz9527/dugong.git')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeDiscoveredRemoteUrl('git@github-ykz:ykz9527/dugong.git', { sshConfigText: null })).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(normalizeDiscoveredRemoteUrl('git@custom-alias:acme/service.git', { sshConfigText: null })).toEqual({
            repoUrl: 'https://github.com/acme/service',
            host: 'github.com',
            owner: 'acme',
            repo: 'service',
            displaySlug: 'acme/service'
        })
        expect(normalizeDiscoveredRemoteUrl('git@custom-gl:team/sub/service.git', { sshConfigText: sshConfig })).toEqual({
            repoUrl: 'https://gitlab.com/team/sub/service',
            host: 'gitlab.com',
            owner: 'team/sub',
            repo: 'service',
            displaySlug: 'gitlab.com/team/sub/service'
        })
        expect(normalizeDiscoveredRemoteUrl('ssh://git@ghe-alias:2222/eng/app.git', { sshConfigText: sshConfig })).toEqual({
            repoUrl: 'https://ghe.corp.local/eng/app',
            host: 'ghe.corp.local',
            owner: 'eng',
            repo: 'app',
            displaySlug: 'ghe.corp.local/eng/app'
        })
        expect(normalizeDiscoveredRemoteUrl('git@gitee.com:org/tool.git')).toEqual({
            repoUrl: 'https://gitee.com/org/tool',
            host: 'gitee.com',
            owner: 'org',
            repo: 'tool',
            displaySlug: 'gitee.com/org/tool'
        })
        // Local paths are rejected
        expect(normalizeDiscoveredRemoteUrl('/srv/bare/repo.git')).toBeNull()
        expect(normalizeDiscoveredRemoteUrl('file:///srv/bare/repo.git')).toBeNull()
    })

    it('extracts repo URLs from GitHub, GitLab, and Gitee PR/MR URLs', () => {
        expect(extractRepoFromPullRequestUrl('https://github.com/ykz9527/dugong/pull/137')).toEqual({
            repoUrl: 'https://github.com/ykz9527/dugong',
            host: 'github.com',
            owner: 'ykz9527',
            repo: 'dugong',
            displaySlug: 'ykz9527/dugong'
        })
        expect(extractRepoFromPullRequestUrl('https://gitlab.com/group/sub/proj/-/merge_requests/9')).toEqual({
            repoUrl: 'https://gitlab.com/group/sub/proj',
            host: 'gitlab.com',
            owner: 'group/sub',
            repo: 'proj',
            displaySlug: 'gitlab.com/group/sub/proj'
        })
        expect(extractRepoFromPullRequestUrl('https://gitee.com/team/app/pulls/15')).toEqual({
            repoUrl: 'https://gitee.com/team/app',
            host: 'gitee.com',
            owner: 'team',
            repo: 'app',
            displaySlug: 'gitee.com/team/app'
        })
        expect(extractRepoFromPullRequestUrl('not-a-url')).toBeNull()
    })

    it('parses [remote "origin"] url from git config with fallback to another remote', () => {
        const config = `
[remote "upstream"]
    url = https://github.com/upstream/proj.git
[remote "origin"]
    fetch = +refs/heads/*:refs/remotes/origin/*
    url = git@github-ykz:ykz9527/dugong.git
`
        expect(extractOriginUrlFromGitConfig(config)).toBe('git@github-ykz:ykz9527/dugong.git')

        const onlyOther = `
[remote "upstream"]
    url = "https://github.com/org/only.git"
`
        expect(extractOriginUrlFromGitConfig(onlyOther)).toBe('https://github.com/org/only.git')
    })

    it('reads remote URL read-only from both standard .git dirs and worktree .git pointer files', async () => {
        const root = makeTempDir()
        const mainRepo = join(root, 'main-repo')
        initFakeGitRepo(mainRepo, 'git@github.com:ykz9527/dugong.git')
        const configBefore = readFileSync(join(mainRepo, '.git', 'config'), 'utf8')

        const worktreeGitDir = join(mainRepo, '.git', 'worktrees', 'feat-1')
        mkdirSync(worktreeGitDir, { recursive: true })
        writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8')

        const wtDir = join(root, 'wt-feat-1')
        mkdirSync(wtDir, { recursive: true })
        writeFileSync(join(wtDir, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8')

        const plainDir = join(root, 'plain')
        mkdirSync(plainDir, { recursive: true })

        expect(await isLocalGitRepo(mainRepo)).toBe(true)
        expect(await isLocalGitRepo(wtDir)).toBe(true)
        expect(await isLocalGitRepo(plainDir)).toBe(false)
        expect(await readLocalGitRemoteUrl(mainRepo)).toBe('git@github.com:ykz9527/dugong.git')
        expect(await readLocalGitRemoteUrl(wtDir)).toBe('git@github.com:ykz9527/dugong.git')
        // Strictly read-only: .git/config untouched
        expect(readFileSync(join(mainRepo, '.git', 'config'), 'utf8')).toBe(configBefore)
    })
})

describe('discoverWorkspaceRepos', () => {
    it('discovers direct git roots and 1st-level subdirs, skips ignored dirs, and sorts by recent task activity', async () => {
        const workspace = makeTempDir()
        const directRepo = makeTempDir('dugong-direct-')
        initFakeGitRepo(directRepo, 'https://github.com/org/direct.git')

        const repoA = join(workspace, 'alpha')
        const repoB = join(workspace, 'beta')
        const localOnly = join(workspace, 'local-only')
        const ignoredHidden = join(workspace, '.hidden-repo')
        const ignoredModules = join(workspace, 'node_modules')
        const ignoredWorktrees = join(workspace, 'alpha-worktrees')
        const plainDir = join(workspace, 'notes')

        initFakeGitRepo(repoA, 'git@github.com:org/alpha.git')
        initFakeGitRepo(repoB, 'git@github-ykz:ykz9527/beta.git')
        initFakeGitRepo(localOnly) // no remote
        initFakeGitRepo(ignoredHidden, 'https://github.com/org/hidden.git')
        initFakeGitRepo(ignoredModules, 'https://github.com/org/mod.git')
        initFakeGitRepo(ignoredWorktrees, 'https://github.com/org/wt.git')
        mkdirSync(plainDir, { recursive: true })

        // Outside path should never leak even if present in tasks
        const outsideRepo = makeTempDir('dugong-outside-')
        initFakeGitRepo(outsideRepo, 'https://github.com/secret/repo.git')

        const repos = await discoverWorkspaceRepos({
            userPaths: [workspace, directRepo],
            sshConfigText: null,
            tasks: [
                {
                    workdir: repoB,
                    machineId: 'box-2',
                    pullRequest: null,
                    isolation: 'worktree',
                    updatedAt: 500
                },
                {
                    workdir: outsideRepo,
                    machineId: 'box-9',
                    pullRequest: { url: 'https://github.com/secret/repo/pull/1' },
                    isolation: 'worktree',
                    updatedAt: 999
                }
            ]
        })

        expect(repos.map((r) => r.workdir)).toEqual([repoB, repoA, directRepo, localOnly])
        expect(repos[0]).toEqual({
            workdir: repoB,
            name: 'beta',
            repoUrl: 'https://github.com/ykz9527/beta',
            displaySlug: 'ykz9527/beta',
            machineId: 'box-2'
        })
        expect(repos[3]).toEqual({
            workdir: localOnly,
            name: 'local-only',
            repoUrl: null,
            displaySlug: null,
            machineId: null
        })
    })

    it('falls back to historical task PR URLs and probes remote machines when local paths are unreadable', async () => {
        const remoteMachine = {
            id: 'remote-1',
            namespace: 'default',
            active: true,
            metadata: { workspaceRoots: ['/remote/kzz'] }
        } as unknown as Machine

        const repos = await discoverWorkspaceRepos({
            userPaths: ['/remote/kzz'],
            namespace: 'default',
            disableLocalFs: true,
            sshConfigText: null,
            tasks: [
                {
                    workdir: '/remote/kzz/dugong',
                    machineId: 'remote-1',
                    pullRequest: { url: 'https://github.com/ykz9527/dugong/pull/135' },
                    isolation: 'worktree',
                    updatedAt: 200
                },
                {
                    workdir: '/remote/other/nope',
                    machineId: 'remote-1',
                    pullRequest: { url: 'https://github.com/other/nope/pull/1' },
                    isolation: 'worktree',
                    updatedAt: 900
                }
            ],
            syncEngine: {
                getOnlineMachinesByNamespace: () => [remoteMachine],
                listMachineDirectory: async (_machineId, path) => {
                    if (path === '/remote/kzz') {
                        return {
                            success: true,
                            entries: [
                                { name: 'dugong', type: 'directory', isGitRepo: true },
                                { name: 'fresh-repo', type: 'directory', isGitRepo: true },
                                { name: 'legacy-probe', type: 'directory' },
                                { name: 'dugong-worktrees', type: 'directory', isGitRepo: true },
                                { name: '.hidden', type: 'directory', isGitRepo: true },
                                { name: 'plain-folder', type: 'directory', isGitRepo: false }
                            ]
                        }
                    }
                    if (path === '/remote/kzz/legacy-probe') {
                        return {
                            success: true,
                            entries: [{ name: '.git', type: 'directory' }]
                        }
                    }
                    return { success: false, error: 'not found' }
                }
            }
        })

        expect(repos).toEqual([
            {
                workdir: '/remote/kzz/dugong',
                name: 'dugong',
                repoUrl: 'https://github.com/ykz9527/dugong',
                displaySlug: 'ykz9527/dugong',
                machineId: 'remote-1'
            },
            {
                workdir: '/remote/kzz/fresh-repo',
                name: 'fresh-repo',
                repoUrl: null,
                displaySlug: null,
                machineId: 'remote-1'
            },
            {
                workdir: '/remote/kzz/legacy-probe',
                name: 'legacy-probe',
                repoUrl: null,
                displaySlug: null,
                machineId: 'remote-1'
            }
        ])
    })

    it('resolves repoUrl from workdir via local .git/config or task PR URL and enforces userPaths ownership', async () => {
        const root = makeTempDir()
        const repoDir = join(root, 'app')
        initFakeGitRepo(repoDir, 'git@github.com:ykz9527/app.git')

        expect(await resolveRepoFromWorkdir({
            workdir: `${repoDir}/`,
            userPaths: [root],
            sshConfigText: null
        })).toMatchObject({
            repoUrl: 'https://github.com/ykz9527/app',
            displaySlug: 'ykz9527/app'
        })

        // Rejects workdirs outside userPaths
        expect(await resolveRepoFromWorkdir({
            workdir: repoDir,
            userPaths: ['/some/other/root'],
            sshConfigText: null
        })).toBeNull()

        // Falls back to task PR URL when local disk is unreadable
        expect(await resolveRepoFromWorkdir({
            workdir: '/remote/kzz/svc',
            userPaths: ['/remote/kzz'],
            disableLocalFs: true,
            tasks: [
                {
                    workdir: '/remote/kzz/svc',
                    pullRequest: { url: 'https://github.com/acme/svc/pull/44' },
                    updatedAt: 100
                }
            ]
        })).toMatchObject({
            repoUrl: 'https://github.com/acme/svc',
            displaySlug: 'acme/svc'
        })
    })

    it('maintains strict linear fs I/O across N and 10N repositories without redundant re-scans', async () => {
        activeIo = countIo()
        await expectIoAtScale(
            (size) => {
                const workspace = makeTempDir('dugong-repo-scale-')
                const tasks: Array<{
                    workdir: string
                    machineId: string | null
                    pullRequest: null
                    isolation: 'worktree'
                    updatedAt: number
                }> = []
                for (let i = 0; i < size; i += 1) {
                    const name = `repo-${String(i).padStart(3, '0')}`
                    const dir = join(workspace, name)
                    initFakeGitRepo(dir, `https://github.com/org/${name}.git`)
                    tasks.push({
                        workdir: dir,
                        machineId: 'box-1',
                        pullRequest: null,
                        isolation: 'worktree',
                        updatedAt: i + 1
                    })
                }
                // Ignored directories must not add extra stat/readFile operations.
                initFakeGitRepo(join(workspace, '.hidden-repo'), 'https://github.com/org/hidden.git')
                initFakeGitRepo(join(workspace, 'node_modules'), 'https://github.com/org/mod.git')
                initFakeGitRepo(join(workspace, 'repo-000-worktrees'), 'https://github.com/org/wt.git')
                return { workspace, tasks }
            },
            async (state, size) => {
                const repos = await discoverWorkspaceRepos({
                    userPaths: [state.workspace],
                    tasks: state.tasks,
                    sshConfigText: null
                })
                expect(repos).toHaveLength(size)
            },
            {
                n: 5,
                // 3 root calls (stat root, stat root/.git, readdir root) + 2 calls per repo (stat .git, readFile config).
                ceiling: (size) => ({ fs: 3 + 2 * size, rpc: 0, sql: 0 }),
                io: activeIo
            }
        )
    })

    it('bounds local directory probing to MAX_LOCAL_CHILDREN_PER_ROOT at 10N scale', async () => {
        activeIo = countIo()
        await expectIoAtScale(
            (size) => {
                const workspace = makeTempDir('dugong-repo-cap-')
                for (let i = 0; i < size; i += 1) {
                    mkdirSync(join(workspace, `folder-${String(i).padStart(3, '0')}`))
                }
                return { workspace }
            },
            async (state) => {
                const repos = await discoverWorkspaceRepos({
                    userPaths: [state.workspace],
                    sshConfigText: null
                })
                expect(repos).toEqual([])
            },
            {
                n: 25,
                // 3 root calls + at most 200 child .git stat probes even at 10N=250 folders.
                ceiling: (size) => ({ fs: 3 + Math.min(size, 200), rpc: 0, sql: 0 }),
                io: activeIo
            }
        )
    })
})
