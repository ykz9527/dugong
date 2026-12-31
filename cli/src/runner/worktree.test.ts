import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
    branchHasNewCommits,
    createWorktree,
    deleteMergedBranch,
    findHiddenModifiedTrackedFiles,
    removeWorktree,
    resolveWorktreeRepoRoot,
    teardownWorktree,
    worktreeDirtyFileCount
} from './worktree';

describe('worktree teardown', () => {
    const temps: string[] = [];

    afterEach(() => {
        for (const dir of temps.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best-effort cleanup
            }
        }
    });

    function tempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        temps.push(dir);
        return dir;
    }

    function git(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        });
    }

    /** A repo with one commit on a branch named `main`. */
    function makeRepo(): string {
        const repo = tempDir('hapi-worktree-');
        git(repo, ['init']);
        // `--initial-branch` needs git 2.28+; `symbolic-ref` on an unborn HEAD
        // does the same thing everywhere.
        git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);
        return repo;
    }

    async function makeWorktree(repo: string, nameHint: string): Promise<{ path: string; branch: string }> {
        const result = await createWorktree({ basePath: repo, nameHint });
        if (!result.ok) throw new Error(result.error);
        return { path: result.info.worktreePath, branch: result.info.branch };
    }

    describe('worktreeDirtyFileCount', () => {
        it('reports zero for a clean worktree', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'clean');
            expect(await worktreeDirtyFileCount(worktree.path)).toBe(0);
        });

        it('counts untracked and modified files', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'dirty');

            writeFileSync(join(worktree.path, 'scratch.txt'), 'new\n');
            writeFileSync(join(worktree.path, 'README'), 'changed\n');

            expect(await worktreeDirtyFileCount(worktree.path)).toBe(2);
        });

        it('throws for an unreadable path instead of calling it clean', async () => {
            await expect(worktreeDirtyFileCount(join(tmpdir(), 'hapi-does-not-exist'))).rejects.toThrow();
        });

        it('counts past the default 1 MB exec buffer', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'many');
            // ~40 bytes per porcelain line; 30k files is well past 1 MB.
            for (let i = 0; i < 30_000; i++) {
                writeFileSync(join(worktree.path, `untracked-file-with-a-longish-name-${i}.txt`), '');
            }
            expect(await worktreeDirtyFileCount(worktree.path)).toBe(30_000);
        }, 60_000);
    });

    describe('resolveWorktreeRepoRoot', () => {
        it('finds the repository a worktree belongs to', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'owner');
            expect(realpathSync(await resolveWorktreeRepoRoot(worktree.path))).toBe(realpathSync(repo));
        });
    });

    describe('teardownWorktree', () => {
        it('probes without removing anything', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'probe');
            expect(await teardownWorktree({ worktreePath: worktree.path, probe: true })).toEqual({ outcome: 'clean' });

            writeFileSync(join(worktree.path, 'scratch.txt'), 'new\n');
            expect(await teardownWorktree({ worktreePath: worktree.path, probe: true, force: true }))
                .toEqual({ outcome: 'dirty', changedFiles: 1 });
            expect(existsSync(join(worktree.path, 'scratch.txt'))).toBe(true);
        });

        it('keeps a dirty worktree unless forced', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'keepdirty');
            writeFileSync(join(worktree.path, 'scratch.txt'), 'new\n');

            expect(await teardownWorktree({ worktreePath: worktree.path })).toMatchObject({
                outcome: 'dirty',
                changedFiles: 1,
                branch: worktree.branch
            });
            expect(existsSync(worktree.path)).toBe(true);

            expect(await teardownWorktree({ worktreePath: worktree.path, force: true, branch: worktree.branch }))
                .toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(worktree.path)).toBe(false);
        });

        it('removes nothing when the status cannot be read', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'unreadable');
            writeFileSync(join(worktree.path, 'scratch.txt'), 'new\n');
            // A corrupt index makes `git status` fail while the worktree is
            // still recognisably a linked worktree.
            const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: worktree.path, encoding: 'utf8' }).trim();
            writeFileSync(resolve(worktree.path, gitDir, 'index'), 'garbage');

            const result = await teardownWorktree({ worktreePath: worktree.path });
            expect(result.outcome).toBe('error');
            expect(existsSync(join(worktree.path, 'scratch.txt'))).toBe(true);
        });

        it('refuses a primary checkout', async () => {
            const repo = makeRepo();
            expect(await teardownWorktree({ worktreePath: repo, force: true })).toEqual({ outcome: 'not-a-worktree' });
        });
    });

    describe('deleteMergedBranch', () => {
        it('deletes a branch with no commits of its own', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'merged');

            // Remove the worktree first — git refuses to delete a checked-out branch.
            expect((await removeWorktree({ repoRoot: repo, worktreePath: worktree.path })).ok).toBe(true);
            expect(await deleteMergedBranch({ repoRoot: repo, branch: worktree.branch })).toBe('deleted');
        });

        it('keeps a branch that still holds unmerged work', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'unmerged');

            writeFileSync(join(worktree.path, 'feature.txt'), 'work\n');
            git(worktree.path, ['add', 'feature.txt']);
            git(worktree.path, ['commit', '-m', 'feature']);

            await removeWorktree({ repoRoot: repo, worktreePath: worktree.path });

            expect(await deleteMergedBranch({ repoRoot: repo, branch: worktree.branch })).toBe('kept-unmerged');
            // The commit is still reachable.
            const branches = execFileSync('git', ['branch', '--list', worktree.branch], { cwd: repo, encoding: 'utf8' });
            expect(branches.trim().length).toBeGreaterThan(0);
        });

        it('reports a branch that is not there', async () => {
            const repo = makeRepo();
            expect(await deleteMergedBranch({ repoRoot: repo, branch: 'no-such-branch' })).toBe('not-found');
        });
    });

    describe('branchHasNewCommits', () => {
        it('says no for a branch still where it was cut', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'untouched');
            expect(await branchHasNewCommits({ repoRoot: repo, branch: worktree.branch })).toBe(false);
        });

        it('says yes once the branch has a commit of its own', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'committed');
            writeFileSync(join(worktree.path, 'feature.txt'), 'work\n');
            git(worktree.path, ['add', 'feature.txt']);
            git(worktree.path, ['commit', '-m', 'feature']);
            expect(await branchHasNewCommits({ repoRoot: repo, branch: worktree.branch })).toBe(true);
        });

        it('errs on the side of keeping a branch it cannot read', async () => {
            const repo = makeRepo();
            expect(await branchHasNewCommits({ repoRoot: repo, branch: 'no-such-branch' })).toBe(true);
        });
    });

    describe('removeWorktree', () => {
        it('removes the checkout but leaves the branch behind', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'removeme');

            expect((await removeWorktree({ repoRoot: repo, worktreePath: worktree.path })).ok).toBe(true);

            const list = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
            expect(list).not.toContain(worktree.path);
            const branches = execFileSync('git', ['branch', '--list', worktree.branch], { cwd: repo, encoding: 'utf8' });
            expect(branches.trim().length).toBeGreaterThan(0);
        });
    });
    describe('createWorktree', () => {
        it('forks from a freshly initialised repo with no commits', async () => {
            const repo = tempDir('hapi-worktree-empty-');
            git(repo, ['init']);
            git(repo, ['config', 'user.name', 'test']);
            git(repo, ['config', 'user.email', 'test@example.com']);

            const result = await createWorktree({ basePath: repo, nameHint: 'first', baseRef: 'main' });
            if (!result.ok) throw new Error(result.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            const log = execFileSync('git', ['log', '--format=%s', result.info.branch], { cwd: repo }).toString().trim();
            expect(log).toBe('Initial commit');
        });

        it('fills in a missing user.name for the initial commit', async () => {
            const repo = tempDir('hapi-worktree-noname-');
            git(repo, ['init']);
            git(repo, ['config', 'user.email', 'only-email@example.com']);
            const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
            process.env.GIT_CONFIG_GLOBAL = '/dev/null';
            process.env.GIT_CONFIG_NOSYSTEM = '1';
            try {
                const result = await createWorktree({ basePath: repo, nameHint: 'noname' });
                if (!result.ok) throw new Error(result.error);
                temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
                const author = execFileSync('git', ['log', '--format=%an <%ae>', result.info.branch], { cwd: repo }).toString().trim();
                expect(author).toBe('dugong <only-email@example.com>');
            } finally {
                if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
                else process.env.GIT_CONFIG_GLOBAL = saved.global;
                if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
                else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
            }
        });

        it('forks from the given base ref', async () => {
            const repo = makeRepo();
            git(repo, ['checkout', '-b', 'other']);
            git(repo, ['commit', '--allow-empty', '-m', 'on other']);
            const result = await createWorktree({ basePath: repo, nameHint: 'based', baseRef: 'main' });
            if (!result.ok) throw new Error(result.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
            const subject = execFileSync('git', ['log', '-1', '--format=%s', result.info.branch], { cwd: repo }).toString().trim();
            expect(subject).toBe('init');
        });

        it('rejects a base ref that does not name a commit', async () => {
            const repo = makeRepo();
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
            const result = await createWorktree({ basePath: repo, nameHint: 'typo', baseRef: 'mian' });
            expect(result.ok).toBe(false);
            if (result.ok) return;
            expect(result.error).toContain('Base ref "mian" does not name a commit');
        });

        it('does not read an option-like base ref as a git option', async () => {
            const repo = makeRepo();
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
            const result = await createWorktree({ basePath: repo, nameHint: 'opt', baseRef: '--no-checkout' });
            expect(result.ok).toBe(false);
            if (result.ok) return;
            expect(result.error).toContain('Base ref "--no-checkout" does not name a commit');
            const branches = execFileSync('git', ['branch', '--list', 'dugong-opt'], { cwd: repo, encoding: 'utf8' });
            expect(branches.trim()).toBe('');
        });
    });

    describe('teardownWorktree with mergedHeadSha (F15)', () => {
        it('removes a clean worktree under keepUnmerged when its branch tip matches mergedHeadSha, and keeps it if extra commits exist', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'merged-pr' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            writeFileSync(join(created.info.worktreePath, 'feature.txt'), 'ok\n');
            git(created.info.worktreePath, ['add', 'feature.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'feat']);
            const tipSha = execFileSync('git', ['rev-parse', `refs/heads/${created.info.branch}`], { cwd: repo, encoding: 'utf8' }).trim();

            // Without mergedHeadSha, keepUnmerged refuses because commits exist beyond creation.
            const refused = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(refused).toEqual({ outcome: 'unmerged', branch: created.info.branch, headSha: tipSha });

            // With a mismatched mergedHeadSha (e.g. extra commit after merge), still refuses.
            const mismatched = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true,
                mergedHeadSha: 'deadbeef1234567'
            });
            expect(mismatched).toEqual({ outcome: 'unmerged', branch: created.info.branch, headSha: tipSha });

            // With matching mergedHeadSha, removes the clean worktree safely.
            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true,
                mergedHeadSha: tipSha
            });
            expect(removed.outcome).toBe('removed');
            expect(existsSync(created.info.worktreePath)).toBe(false);
        });

        it('treats a branch merged into local refs/remotes/origin/main as safe even when primary HEAD is stale', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'merged-origin' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            writeFileSync(join(created.info.worktreePath, 'remote.txt'), 'ok\n');
            git(created.info.worktreePath, ['add', 'remote.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'feat on branch']);
            const tipSha = execFileSync('git', ['rev-parse', `refs/heads/${created.info.branch}`], { cwd: repo, encoding: 'utf8' }).trim();

            // Advance refs/remotes/origin/main to include the branch commit while primary HEAD stays behind.
            git(repo, ['update-ref', 'refs/remotes/origin/main', tipSha]);

            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(removed.outcome).toBe('removed');
            expect(existsSync(created.info.worktreePath)).toBe(false);
        });

        it('reclaims a worktree switched to a new squash-merged branch matching mergedHeadSha while preserving the old unmerged task branch', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'switch-squash' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            // Leave superseded unmerged commits on the initial task branch.
            writeFileSync(join(created.info.worktreePath, 'old-attempt.txt'), 'superseded\n');
            git(created.info.worktreePath, ['add', 'old-attempt.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'superseded attempt']);

            // Switch to a new branch from main, commit, and treat it as squash-merged via mergedHeadSha.
            git(created.info.worktreePath, ['checkout', '-b', 'result-split', 'main']);
            writeFileSync(join(created.info.worktreePath, 'result.txt'), 'final\n');
            git(created.info.worktreePath, ['add', 'result.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'feat: result split']);
            const resultSplitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: created.info.worktreePath, encoding: 'utf8' }).trim();

            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true,
                mergedHeadSha: resultSplitSha
            });

            expect(removed).toEqual({ outcome: 'removed', branch: 'kept-unmerged' });
            expect(existsSync(created.info.worktreePath)).toBe(false);
            // Both unmerged local branches are preserved (never force-deleted with -D).
            const oldBranch = execFileSync('git', ['branch', '--list', created.info.branch], { cwd: repo, encoding: 'utf8' }).trim();
            expect(oldBranch).toContain(created.info.branch);
            const newBranch = execFileSync('git', ['branch', '--list', 'result-split'], { cwd: repo, encoding: 'utf8' }).trim();
            expect(newBranch).toContain('result-split');
        });

        it('reclaims a worktree switched to a normally merged branch, deletes that merged branch via -d, and preserves the old unmerged branch', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'switch-merge' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            writeFileSync(join(created.info.worktreePath, 'old.txt'), 'old\n');
            git(created.info.worktreePath, ['add', 'old.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'old commit']);

            git(created.info.worktreePath, ['checkout', '-b', 'feat/normal-merge', 'main']);
            writeFileSync(join(created.info.worktreePath, 'new.txt'), 'new\n');
            git(created.info.worktreePath, ['add', 'new.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'feat: normal merge']);

            // Normal merge into main in primary checkout.
            git(repo, ['merge', '--no-ff', 'feat/normal-merge', '-m', 'Merge feat/normal-merge']);

            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });

            expect(removed).toEqual({ outcome: 'removed', branch: 'kept-unmerged' });
            expect(existsSync(created.info.worktreePath)).toBe(false);
            // The actually merged branch was cleaned up via `git branch -d`.
            expect(execFileSync('git', ['branch', '--list', 'feat/normal-merge'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
            // The superseded initial branch with unmerged commits stays safe.
            expect(execFileSync('git', ['branch', '--list', created.info.branch], { cwd: repo, encoding: 'utf8' }).trim()).toContain(created.info.branch);
        });

        it('refuses cleanup and reports the actual checked-out branch when a switched branch still has unmerged commits', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'switch-unmerged' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            git(created.info.worktreePath, ['checkout', '-b', 'feat/still-wip', 'main']);
            writeFileSync(join(created.info.worktreePath, 'wip.txt'), 'wip\n');
            git(created.info.worktreePath, ['add', 'wip.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'wip commit']);
            const wipSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: created.info.worktreePath, encoding: 'utf8' }).trim();

            const refused = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true,
                mergedHeadSha: 'deadbeef1234567'
            });

            expect(refused).toEqual({ outcome: 'unmerged', branch: 'feat/still-wip', headSha: wipSha });
            expect(existsSync(created.info.worktreePath)).toBe(true);

            // Cutting a fresh branch from an unmerged branch with zero additional commits must still be protected.
            git(created.info.worktreePath, ['checkout', '-b', 'feat/cut-from-wip']);
            const cutFromWip = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(cutFromWip).toEqual({ outcome: 'unmerged', branch: 'feat/cut-from-wip', headSha: wipSha });
            expect(existsSync(created.info.worktreePath)).toBe(true);
        });

        it('reclaims a squash-merged worktree with zero diff against origin/main even without mergedHeadSha, while protecting unpushed empty commits', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'zero-diff' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            // Leave unmerged old commit on initial task branch.
            writeFileSync(join(created.info.worktreePath, 'stale.txt'), 'stale\n');
            git(created.info.worktreePath, ['add', 'stale.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'stale']);

            // Switch to new branch with multiple commits, then squash-merge onto refs/remotes/origin/main.
            git(created.info.worktreePath, ['checkout', '-b', 'feat/multi-squash', 'main']);
            writeFileSync(join(created.info.worktreePath, 'part1.txt'), '1\n');
            git(created.info.worktreePath, ['add', 'part1.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'part 1']);
            writeFileSync(join(created.info.worktreePath, 'part2.txt'), '2\n');
            git(created.info.worktreePath, ['add', 'part2.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'part 2']);

            // Create a separate squash commit in a temporary branch to advance refs/remotes/origin/main while primary HEAD stays behind.
            const squashWt = await createWorktree({ basePath: repo, nameHint: 'origin-squash' });
            if (!squashWt.ok) throw new Error(squashWt.error);
            git(squashWt.info.worktreePath, ['merge', '--squash', 'feat/multi-squash']);
            git(squashWt.info.worktreePath, ['commit', '-m', 'squash PR #17']);
            const originMainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: squashWt.info.worktreePath, encoding: 'utf8' }).trim();
            git(repo, ['update-ref', 'refs/remotes/origin/main', originMainSha]);
            await removeWorktree({ repoRoot: repo, worktreePath: squashWt.info.worktreePath });

            // Probe with keepUnmerged confirms clean + merged without touching the worktree.
            const probed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true,
                probe: true
            });
            expect(probed).toMatchObject({ outcome: 'clean', merged: true, branch: 'feat/multi-squash' });
            expect(existsSync(created.info.worktreePath)).toBe(true);

            // Actual teardown reclaims without mergedHeadSha and preserves the old unmerged branch.
            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(removed).toEqual({ outcome: 'removed', branch: 'kept-unmerged' });
            expect(existsSync(created.info.worktreePath)).toBe(false);
            expect(execFileSync('git', ['branch', '--list', created.info.branch], { cwd: repo, encoding: 'utf8' }).trim()).toContain(created.info.branch);

            // An unpushed --allow-empty commit sitting directly on top of origin/main must NOT be treated as merged.
            const emptyWt = await createWorktree({ basePath: repo, nameHint: 'empty-commit' });
            if (!emptyWt.ok) throw new Error(emptyWt.error);
            git(emptyWt.info.worktreePath, ['checkout', '-b', 'feat/empty', 'refs/remotes/origin/main']);
            git(emptyWt.info.worktreePath, ['commit', '--allow-empty', '-m', 'unpushed empty']);
            const emptyRefused = await teardownWorktree({
                worktreePath: emptyWt.info.worktreePath,
                branch: emptyWt.info.branch,
                keepUnmerged: true
            });
            expect(emptyRefused).toMatchObject({ outcome: 'unmerged', branch: 'feat/empty' });
            expect(existsSync(emptyWt.info.worktreePath)).toBe(true);
        });

        it('reclaims a patch-equivalent branch via git cherry even after newer commits land on origin/main, and refuses when extra unmerged commits remain', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'cherry-check' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            git(created.info.worktreePath, ['checkout', '-b', 'feat/cherry', 'main']);
            writeFileSync(join(created.info.worktreePath, 'patch.txt'), 'patched\n');
            git(created.info.worktreePath, ['add', 'patch.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'feat: patch']);

            // Advance refs/remotes/origin/main with the same patch plus another unrelated commit (trees now differ).
            const originWt = await createWorktree({ basePath: repo, nameHint: 'origin-ahead' });
            if (!originWt.ok) throw new Error(originWt.error);
            writeFileSync(join(originWt.info.worktreePath, 'patch.txt'), 'patched\n');
            git(originWt.info.worktreePath, ['add', 'patch.txt']);
            git(originWt.info.worktreePath, ['commit', '-m', 'squash: patch']);
            writeFileSync(join(originWt.info.worktreePath, 'other.txt'), 'other\n');
            git(originWt.info.worktreePath, ['add', 'other.txt']);
            git(originWt.info.worktreePath, ['commit', '-m', 'other PR']);
            const originMainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: originWt.info.worktreePath, encoding: 'utf8' }).trim();
            git(repo, ['update-ref', 'refs/remotes/origin/main', originMainSha]);
            await removeWorktree({ repoRoot: repo, worktreePath: originWt.info.worktreePath });

            // Add an extra unmerged commit first -> must refuse.
            writeFileSync(join(created.info.worktreePath, 'extra.txt'), 'extra\n');
            git(created.info.worktreePath, ['add', 'extra.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'extra unmerged']);

            const refused = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(refused).toMatchObject({ outcome: 'unmerged', branch: 'feat/cherry' });

            // Reset back to the single patch-equivalent commit -> git cherry confirms it is already in origin/main.
            git(created.info.worktreePath, ['reset', '--hard', 'HEAD~1']);
            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(removed.outcome).toBe('removed');
            expect(existsSync(created.info.worktreePath)).toBe(false);
        });

        it('protects unmerged detached HEAD commits and reclaims merged detached HEAD worktrees', async () => {
            const repo = makeRepo();
            const created = await createWorktree({ basePath: repo, nameHint: 'detached' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            // Detach HEAD and add an unmerged commit while the initial branch stays untouched.
            git(created.info.worktreePath, ['checkout', '--detach', 'HEAD']);
            writeFileSync(join(created.info.worktreePath, 'detached.txt'), 'work\n');
            git(created.info.worktreePath, ['add', 'detached.txt']);
            git(created.info.worktreePath, ['commit', '-m', 'detached work']);
            const detachedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: created.info.worktreePath, encoding: 'utf8' }).trim();

            const refused = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(refused).toEqual({ outcome: 'unmerged', detached: true, headSha: detachedSha });
            expect(existsSync(created.info.worktreePath)).toBe(true);

            // Once refs/remotes/origin/main contains the detached commit, teardown reclaims it cleanly.
            git(repo, ['update-ref', 'refs/remotes/origin/main', detachedSha]);
            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(created.info.worktreePath)).toBe(false);
        });

        it('never deletes a protected default branch when checked out inside the reclaimed worktree', async () => {
            const repo = makeRepo();
            git(repo, ['checkout', '-b', 'other']);
            const created = await createWorktree({ basePath: repo, nameHint: 'on-main', baseRef: 'main' });
            if (!created.ok) throw new Error(created.error);
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            // Check out `main` inside the worktree while primary repo is on `other`.
            const mainSha = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo, encoding: 'utf8' }).trim();
            git(repo, ['update-ref', 'refs/remotes/origin/main', mainSha]);
            git(created.info.worktreePath, ['checkout', 'main']);

            const removed = await teardownWorktree({
                worktreePath: created.info.worktreePath,
                branch: created.info.branch,
                keepUnmerged: true
            });
            expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(created.info.worktreePath)).toBe(false);
            // Local `main` must remain intact.
            expect(execFileSync('git', ['branch', '--list', 'main'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('main');
        });
    });

    describe('read-only --no-optional-locks, index.lock handling, and hidden tracked edits', () => {
        const originalPath = process.env.PATH;

        afterEach(() => {
            process.env.PATH = originalPath;
        });

        function resolveRealGitBinary(): string {
            return execFileSync('which', ['git'], {
                encoding: 'utf8',
                env: { ...process.env, PATH: originalPath }
            }).trim();
        }

        function installGitRecorder(): string {
            const realGit = resolveRealGitBinary();
            const binDir = tempDir('dugong-worktree-git-shim-');
            const logFile = join(binDir, 'git-args.log');
            const shimPath = join(binDir, 'git');
            writeFileSync(
                shimPath,
                `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
                'utf8'
            );
            chmodSync(shimPath, 0o755);
            process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
            return logFile;
        }

        it('passes --no-optional-locks on read-only git calls while leaving write calls untouched', async () => {
            const repo = tempDir('dugong-worktree-args-');
            git(repo, ['init']);
            const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
            process.env.GIT_CONFIG_GLOBAL = '/dev/null';
            process.env.GIT_CONFIG_NOSYSTEM = '1';

            const logFile = installGitRecorder();
            try {
                const created = await createWorktree({ basePath: repo, nameHint: 'args-check' });
                if (!created.ok) throw new Error(created.error);
                temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

                expect(await worktreeDirtyFileCount(created.info.worktreePath)).toBe(0);
                expect(await branchHasNewCommits({ repoRoot: repo, branch: created.info.branch })).toBe(false);

                const removed = await teardownWorktree({
                    worktreePath: created.info.worktreePath,
                    branch: created.info.branch,
                    keepUnmerged: true
                });
                expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
            } finally {
                if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
                else process.env.GIT_CONFIG_GLOBAL = saved.global;
                if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
                else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
            }

            const lines = readFileSync(logFile, 'utf8').trim().split('\n');
            const readOnlyCommands = new Set([
                'rev-parse',
                'show-ref',
                'config',
                'status',
                'ls-files',
                'symbolic-ref',
                'reflog',
                'merge-base',
                'rev-list',
                'cherry',
                'hash-object'
            ]);
            const writeCommands = new Set(['commit', 'worktree', 'branch']);

            let sawReadOnly = 0;
            let sawWrite = 0;
            for (const line of lines) {
                const tokens = line.split(' ');
                if (tokens[0] === '--no-optional-locks') {
                    const sub = tokens[1] === '-c' ? tokens[3] : tokens[1];
                    expect(writeCommands.has(sub)).toBe(false);
                    expect(readOnlyCommands.has(sub)).toBe(true);
                    sawReadOnly += 1;
                } else {
                    // Write commands may have leading `-c key=val` pairs before `commit`.
                    let idx = 0;
                    while (tokens[idx] === '-c') {
                        idx += 2;
                    }
                    const sub = tokens[idx];
                    expect(writeCommands.has(sub)).toBe(true);
                    sawWrite += 1;
                }
            }

            expect(sawReadOnly).toBeGreaterThan(5);
            expect(sawWrite).toBeGreaterThanOrEqual(4);
            expect(lines.some((line) => line.startsWith('--no-optional-locks status --porcelain'))).toBe(true);
            expect(lines.some((line) => line.startsWith('--no-optional-locks ls-files -v'))).toBe(true);
            expect(lines.some((line) => line.startsWith('-c user.name=dugong -c user.email=dugong@localhost commit '))).toBe(true);
        });

        it('waits briefly for a recent active index.lock during createWorktree and teardownWorktree and proceeds after release', async () => {
            const repo = makeRepo();
            const repoLockPath = join(realpathSync(join(repo, '.git')), 'index.lock');
            writeFileSync(repoLockPath, '');

            const releaseCreateLock = setTimeout(() => {
                rmSync(repoLockPath, { force: true });
            }, 220);

            let createdPath = '';
            let createdBranch = '';
            try {
                const created = await createWorktree({ basePath: repo, nameHint: 'active-lock' });
                if (!created.ok) throw new Error(created.error);
                temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
                createdPath = created.info.worktreePath;
                createdBranch = created.info.branch;
            } finally {
                clearTimeout(releaseCreateLock);
            }

            const wtGitDir = realpathSync(
                execFileSync('git', ['rev-parse', '--git-dir'], { cwd: createdPath, encoding: 'utf8' }).trim()
            );
            const wtLockPath = join(wtGitDir, 'index.lock');
            writeFileSync(wtLockPath, '');

            const releaseRemoveLock = setTimeout(() => {
                rmSync(wtLockPath, { force: true });
            }, 220);

            try {
                const removed = await teardownWorktree({
                    worktreePath: createdPath,
                    branch: createdBranch
                });
                expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
                expect(existsSync(createdPath)).toBe(false);
            } finally {
                clearTimeout(releaseRemoveLock);
            }
        });

        it('reports clear diagnostic and preserves stale (>10m) index.lock without deleting it on create and teardown', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'stale-lock');
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            const wtGitDir = realpathSync(
                execFileSync('git', ['rev-parse', '--git-dir'], { cwd: worktree.path, encoding: 'utf8' }).trim()
            );
            const wtLockPath = join(wtGitDir, 'index.lock');
            writeFileSync(wtLockPath, '');
            const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1_000);
            utimesSync(wtLockPath, fifteenMinutesAgo, fifteenMinutesAgo);

            const teardownResult = await teardownWorktree({
                worktreePath: worktree.path,
                branch: worktree.branch,
                force: true
            });
            expect(teardownResult.outcome).toBe('error');
            if (teardownResult.outcome === 'error') {
                expect(teardownResult.message).toContain(wtLockPath);
                expect(teardownResult.message).toContain('不会自动删除');
            }
            expect(existsSync(wtLockPath)).toBe(true);
            expect(existsSync(worktree.path)).toBe(true);

            // Also verify createWorktree fails fast and preserves a stale primary repo index.lock.
            const repoLockPath = join(realpathSync(join(repo, '.git')), 'index.lock');
            writeFileSync(repoLockPath, '');
            utimesSync(repoLockPath, fifteenMinutesAgo, fifteenMinutesAgo);

            const createResult = await createWorktree({ basePath: repo, nameHint: 'stale-create' });
            expect(createResult.ok).toBe(false);
            if (!createResult.ok) {
                expect(createResult.error).toContain(repoLockPath);
                expect(createResult.error).toContain('不会自动删除');
            }
            expect(existsSync(repoLockPath)).toBe(true);
        });

        it('times out on a persistent active index.lock during removeWorktree without deleting lock or worktree', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'timeout-lock');
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            const wtGitDir = realpathSync(
                execFileSync('git', ['rev-parse', '--git-dir'], { cwd: worktree.path, encoding: 'utf8' }).trim()
            );
            const wtLockPath = join(wtGitDir, 'index.lock');
            writeFileSync(wtLockPath, '');

            const result = await removeWorktree({ repoRoot: repo, worktreePath: worktree.path });
            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.error).toContain(wtLockPath);
                expect(result.error).toContain('不会自动删除');
            }
            expect(existsSync(wtLockPath)).toBe(true);
            expect(existsSync(worktree.path)).toBe(true);
        });

        it('does not false-positive on unmodified assume-unchanged or skip-worktree files', async () => {
            const repo = makeRepo();
            writeFileSync(join(repo, 'local.env'), 'KEY=1\n');
            git(repo, ['add', 'local.env']);
            git(repo, ['commit', '-m', 'add local.env']);

            const worktree = await makeWorktree(repo, 'hidden-clean');
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            git(worktree.path, ['update-index', '--assume-unchanged', 'README']);
            git(worktree.path, ['update-index', '--skip-worktree', 'local.env']);

            expect(await findHiddenModifiedTrackedFiles(worktree.path)).toEqual([]);
            expect(await worktreeDirtyFileCount(worktree.path)).toBe(0);

            const removed = await teardownWorktree({
                worktreePath: worktree.path,
                branch: worktree.branch
            });
            expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(worktree.path)).toBe(false);
        });

        it('blocks non-force teardown when skip-worktree or assume-unchanged tracked files have real edits, and allows force: true', async () => {
            const repo = makeRepo();
            writeFileSync(join(repo, 'config.json'), '{"mode":"prod"}\n');
            git(repo, ['add', 'config.json']);
            git(repo, ['commit', '-m', 'add config']);

            // Case 1: skip-worktree modified file (invisible to `git status --porcelain`).
            const skipWt = await makeWorktree(repo, 'skip-dirty');
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
            git(skipWt.path, ['update-index', '--skip-worktree', 'config.json']);
            writeFileSync(join(skipWt.path, 'config.json'), '{"mode":"local-secret-edit"}\n');

            const rawStatusSkip = execFileSync('git', ['status', '--porcelain'], { cwd: skipWt.path, encoding: 'utf8' });
            expect(rawStatusSkip.trim()).toBe('');

            expect(await findHiddenModifiedTrackedFiles(skipWt.path)).toEqual(['config.json']);
            expect(await worktreeDirtyFileCount(skipWt.path)).toBe(1);
            expect(await teardownWorktree({ worktreePath: skipWt.path, branch: skipWt.branch })).toMatchObject({
                outcome: 'dirty',
                changedFiles: 1,
                branch: skipWt.branch
            });
            expect(existsSync(skipWt.path)).toBe(true);

            // `force: true` still forcibly cleans up.
            expect(await teardownWorktree({ worktreePath: skipWt.path, branch: skipWt.branch, force: true }))
                .toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(skipWt.path)).toBe(false);

            // Case 2: assume-unchanged modified file (invisible to `git status --porcelain`).
            const assumeWt = await makeWorktree(repo, 'assume-dirty');
            git(assumeWt.path, ['update-index', '--assume-unchanged', 'README']);
            writeFileSync(join(assumeWt.path, 'README'), 'unsaved local edit\n');

            const rawStatusAssume = execFileSync('git', ['status', '--porcelain'], { cwd: assumeWt.path, encoding: 'utf8' });
            expect(rawStatusAssume.trim()).toBe('');

            expect(await findHiddenModifiedTrackedFiles(assumeWt.path)).toEqual(['README']);
            expect(await worktreeDirtyFileCount(assumeWt.path)).toBe(1);
            expect(await teardownWorktree({ worktreePath: assumeWt.path, branch: assumeWt.branch })).toMatchObject({
                outcome: 'dirty',
                changedFiles: 1,
                branch: assumeWt.branch
            });
            expect(existsSync(assumeWt.path)).toBe(true);

            expect(await teardownWorktree({ worktreePath: assumeWt.path, branch: assumeWt.branch, force: true }))
                .toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(assumeWt.path)).toBe(false);
        });

        it('fails closed when hidden tracked file inspection fails unexpectedly', async () => {
            const repo = makeRepo();
            const worktree = await makeWorktree(repo, 'hidden-fail-closed');
            temps.push(join(repo, '..', `${basename(repo)}-worktrees`));

            git(worktree.path, ['update-index', '--skip-worktree', 'README']);
            const readmePath = join(worktree.path, 'README');

            if (typeof process.getuid === 'function' && process.getuid() !== 0) {
                chmodSync(readmePath, 0o000);
                try {
                    const result = await teardownWorktree({
                        worktreePath: worktree.path,
                        branch: worktree.branch
                    });
                    expect(result.outcome).toBe('error');
                    expect(existsSync(worktree.path)).toBe(true);
                } finally {
                    chmodSync(readmePath, 0o644);
                }
            }

            // Always verify invalid directory fails closed for findHiddenModifiedTrackedFiles.
            await expect(findHiddenModifiedTrackedFiles(join(tmpdir(), 'dugong-missing-wt-dir'))).rejects.toThrow();
        });
    });
});
