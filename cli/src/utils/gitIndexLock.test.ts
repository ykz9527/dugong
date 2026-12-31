import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    parseGitdirPointer,
    resolveGitDir,
    resolveGitIndexLockPath,
    waitForGitIndexLock,
    waitForGitIndexLockForPaths
} from './gitIndexLock';

describe('gitIndexLock', () => {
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

    function makeRepo(): string {
        const repo = tempDir('dugong-lock-repo-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README.md'), 'hello\n');
        git(repo, ['add', 'README.md']);
        git(repo, ['commit', '-m', 'init']);
        return repo;
    }

    it('parses gitdir pointers cleanly and rejects invalid markers', () => {
        expect(parseGitdirPointer('gitdir: /tmp/repo/.git/worktrees/task-1\n')).toBe('/tmp/repo/.git/worktrees/task-1');
        expect(parseGitdirPointer('GITDIR:   ../.git/worktrees/task-2  \r\nignored-line')).toBe('../.git/worktrees/task-2');
        expect(parseGitdirPointer('gitdir:   \n')).toBeNull();
        expect(parseGitdirPointer('not a gitdir file\n')).toBeNull();
    });

    it('resolves gitDir and index.lock for primary repos, subdirectories, and linked worktrees', async () => {
        const repo = makeRepo();
        const nested = join(repo, 'packages', 'sub');
        mkdirSync(nested, { recursive: true });

        const primaryGitDir = realpathSync(join(repo, '.git'));
        expect(await resolveGitDir(repo)).toBe(primaryGitDir);
        expect(await resolveGitDir(nested)).toBe(primaryGitDir);
        expect(await resolveGitIndexLockPath(repo)).toEqual({
            gitDir: primaryGitDir,
            lockPath: join(primaryGitDir, 'index.lock')
        });

        const linkedBase = tempDir('dugong-lock-wt-');
        const linked = join(linkedBase, 'feature');
        git(repo, ['worktree', 'add', '-b', 'dugong-lock-feature', linked]);
        const linkedSub = join(linked, 'deep', 'dir');
        mkdirSync(linkedSub, { recursive: true });

        const expectedWorktreeGitDir = realpathSync(
            execFileSync('git', ['rev-parse', '--git-dir'], { cwd: linked, encoding: 'utf8' }).trim()
        );
        expect(await resolveGitDir(linked)).toBe(expectedWorktreeGitDir);
        expect(await resolveGitDir(linkedSub)).toBe(expectedWorktreeGitDir);
        expect(await resolveGitIndexLockPath(linked)).toEqual({
            gitDir: expectedWorktreeGitDir,
            lockPath: join(expectedWorktreeGitDir, 'index.lock')
        });

        // Also support relative `gitdir:` pointers in `.git` files.
        const relPointer = relative(linked, expectedWorktreeGitDir);
        writeFileSync(join(linked, '.git'), `gitdir: ${relPointer}\n`);
        expect(await resolveGitDir(linked)).toBe(expectedWorktreeGitDir);

        // Ignore an empty/invalid `.git` directory so stray folders are never mistaken for a repo.
        const fakeRoot = tempDir('dugong-lock-invalid-');
        mkdirSync(join(fakeRoot, '.git'));
        expect(await resolveGitDir(fakeRoot)).toBeNull();
    });

    it('returns clear immediately when no index.lock exists', async () => {
        const repo = makeRepo();
        const result = await waitForGitIndexLock(repo);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.status).toBe('clear');
        expect(result.lockPath).toBe(join(realpathSync(join(repo, '.git')), 'index.lock'));
        expect(result.waitedMs).toBe(0);
    });

    it('waits briefly for a recent active index.lock and proceeds once released', async () => {
        const repo = makeRepo();
        const lockPath = join(realpathSync(join(repo, '.git')), 'index.lock');
        writeFileSync(lockPath, '');

        const timer = setTimeout(() => {
            rmSync(lockPath, { force: true });
        }, 120);

        try {
            const result = await waitForGitIndexLock(repo, {
                pollIntervalMs: 40,
                maxWaitMs: 1_000
            });
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.status).toBe('released');
            expect(result.lockPath).toBe(lockPath);
            expect(result.waitedMs).toBeGreaterThanOrEqual(40);
        } finally {
            clearTimeout(timer);
        }
    });

    it('fails with actionable diagnostic and never deletes a stale (>10m) index.lock', async () => {
        const repo = makeRepo();
        const lockPath = join(realpathSync(join(repo, '.git')), 'index.lock');
        writeFileSync(lockPath, '');
        const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1_000);
        utimesSync(lockPath, fifteenMinutesAgo, fifteenMinutesAgo);

        const startedAt = Date.now();
        const result = await waitForGitIndexLock(repo);
        const elapsedMs = Date.now() - startedAt;

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.status).toBe('stale');
        expect(result.lockPath).toBe(lockPath);
        expect(result.waitedMs).toBe(0);
        expect(elapsedMs).toBeLessThan(500);
        expect(result.message).toContain(lockPath);
        expect(result.message).toContain('不会自动删除');
        expect(result.message).toContain('手动清理');
        expect(existsSync(lockPath)).toBe(true);
    });

    it('times out on a persistent recent index.lock without deleting it', async () => {
        const repo = makeRepo();
        const linked = join(tempDir('dugong-lock-timeout-'), 'wt');
        git(repo, ['worktree', 'add', '-b', 'dugong-lock-timeout', linked]);
        const loc = await resolveGitIndexLockPath(linked);
        if (!loc) throw new Error('expected worktree lock path');

        writeFileSync(loc.lockPath, '');

        const result = await waitForGitIndexLockForPaths([linked, repo, linked], {
            pollIntervalMs: 30,
            maxWaitMs: 120
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.status).toBe('timeout');
        expect(result.lockPath).toBe(loc.lockPath);
        expect(result.message).toContain(loc.lockPath);
        expect(result.message).toContain('不会自动删除');
        expect(existsSync(loc.lockPath)).toBe(true);
    });
});
