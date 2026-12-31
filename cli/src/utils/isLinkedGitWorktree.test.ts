import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { isLinkedGitWorktree } from './isLinkedGitWorktree';

describe('isLinkedGitWorktree', () => {
    const temps: string[] = [];
    const originalPath = process.env.PATH;

    afterEach(() => {
        process.env.PATH = originalPath;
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

    it('returns false for a primary working tree', () => {
        const repo = tempDir('hapi-primary-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);

        expect(isLinkedGitWorktree(repo)).toBe(false);
    });

    it('returns true for a linked git worktree', () => {
        const repo = tempDir('hapi-linked-main-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);

        const linked = join(tempDir('hapi-linked-wt-'), 'feature');
        git(repo, ['worktree', 'add', '-b', 'feature', linked]);

        expect(isLinkedGitWorktree(linked)).toBe(true);
        expect(isLinkedGitWorktree(repo)).toBe(false);
    });

    it('returns false for a non-git directory', () => {
        const dir = tempDir('hapi-nongit-');
        expect(isLinkedGitWorktree(dir)).toBe(false);
    });

    it('passes --no-optional-locks on every rev-parse call and works with index.lock present', () => {
        const repo = tempDir('dugong-linked-lock-main-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);

        const linked = join(tempDir('dugong-linked-lock-wt-'), 'feature');
        git(repo, ['worktree', 'add', '-b', 'feature', linked]);

        const wtGitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: linked, encoding: 'utf8' }).trim();
        writeFileSync(join(wtGitDir, 'index.lock'), '');

        const realGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { ...process.env, PATH: originalPath } }).trim();
        const binDir = tempDir('dugong-linked-git-shim-');
        const logFile = join(binDir, 'git-args.log');
        const shimPath = join(binDir, 'git');
        writeFileSync(
            shimPath,
            `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
            'utf8'
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;

        expect(isLinkedGitWorktree(linked)).toBe(true);

        const lines = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(lines.length).toBeGreaterThanOrEqual(3);
        for (const line of lines) {
            expect(line.startsWith('--no-optional-locks rev-parse ')).toBe(true);
        }
    });
});
